package antigravity

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	"github.com/gp-alex-chen/claude-session-manager/internal/usage"
)

type usageReading struct {
	total, latest     usage.Usage
	count             int
	incomplete, stale bool
}

// The watch owns the cursor. Only the numeric reading crosses into the runtime.
type usageCursor struct {
	usageReading
	info     os.FileInfo
	offset   int64
	boundary [sha256.Size]byte
}

func (p *Adapter) Usage(ctx context.Context, id, dir string) (usage.Summary, error) {
	if err := ctx.Err(); err != nil {
		return usage.Summary{}, err
	}
	if err := p.ValidateSessionID(id); err != nil {
		return usage.Summary{}, err
	}
	result := usage.Summary{Provider: string(provider.Antigravity)}
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, r := range p.runtimes {
		if r.closing || !r.info.IdentityConfirmed || r.expectedID != id || !strings.EqualFold(filepath.Clean(r.dir), filepath.Clean(dir)) {
			continue
		}
		v := r.usage
		if v.count == 0 {
			continue
		}
		if result.SessionFound && (!result.Stale || v.stale) {
			continue
		}
		result.SessionFound = true
		result.SessionTotal = v.total
		result.SessionRequestCount = v.count
		result.Latest = &v.latest
		result.Stale = v.stale
		result.Note = "按当前会话日志统计，含工具调用和上下文压缩，不含独立子会话。"
		if v.incomplete {
			result.Note += " 部分记录缺失或无效，仅统计可核对的用量。"
		}
	}
	return result, nil
}

// A replacement can grow past the old offset before a coalesced notification.
// Sample both ends of the old range without retaining transcript content.
func usageBoundary(f io.ReaderAt, end int64) ([sha256.Size]byte, error) {
	var buf [1024]byte
	head := min(end, 512)
	tail := min(end-head, 512)
	if _, err := f.ReadAt(buf[:head], 0); err != nil {
		return [sha256.Size]byte{}, err
	}
	_, err := f.ReadAt(buf[head:head+tail], end-tail)
	return sha256.Sum256(buf[:head+tail]), err
}

func (c *usageCursor) read(ctx context.Context, path string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("Antigravity 会话日志不是普通文件")
	}
	return c.scan(ctx, f, info)
}

func (c *usageCursor) scan(ctx context.Context, f io.ReaderAt, info os.FileInfo) error {
	next := usageCursor{info: info}
	if c.info != nil && os.SameFile(c.info, info) {
		if info.Size() == c.info.Size() && info.ModTime().Equal(c.info.ModTime()) {
			return nil
		}
		if info.Size() > c.info.Size() {
			prev, err := usageBoundary(f, c.info.Size())
			if err != nil {
				return err
			}
			if prev == c.boundary {
				next.usageReading = c.usageReading
				next.offset = c.offset
			}
		}
	}
	boundary, err := usageBoundary(f, info.Size())
	if err != nil {
		return err
	}
	next.boundary = boundary
	reader := bufio.NewReaderSize(io.NewSectionReader(f, next.offset, info.Size()-next.offset), 64<<10)
	// A writer may be halfway through a JSON record. Commit only through LF,
	// keeping the remaining bytes in the source file for the next notification.
	var line []byte
	var pending int64
	const maxLine = 16 << 20
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		part, err := reader.ReadSlice('\n')
		pending += int64(len(part))
		if err == io.EOF {
			if next.offset+pending != info.Size() {
				return io.ErrUnexpectedEOF
			}
			break
		}
		if err == bufio.ErrBufferFull {
			if pending <= maxLine {
				line = append(line, part...)
			}
			continue
		}
		if err != nil {
			return err
		}
		if pending > maxLine {
			next.incomplete = true
		} else if len(line) == 0 {
			next.addLine(part)
		} else {
			next.addLine(append(line, part...))
		}
		next.offset += pending
		pending = 0
		line = line[:0]
	}
	*c = next
	return nil
}

func (v *usageReading) addLine(line []byte) {
	var step struct {
		Type, Source, Status string
		Input                *int64 `json:"input_tokens"`
		Read                 *int64 `json:"cache_read_tokens"`
		Output               *int64 `json:"output_tokens"`
	}
	if json.Unmarshal(line, &step) != nil {
		v.incomplete = true
		return
	}
	if step.Status != "DONE" || !(step.Type == "PLANNER_RESPONSE" && step.Source == "MODEL" || step.Type == "CHECKPOINT" && step.Source == "SYSTEM") {
		return
	}
	// Preserve zero. The wire format is consumed by JavaScript, so even the
	// aggregate must remain an exact integer. Rewind can reuse step indexes.
	remaining := int64(1<<53-1) - v.total.TotalTokens()
	for _, n := range []*int64{step.Input, step.Read, step.Output} {
		if n == nil || *n < 0 || *n > remaining {
			v.incomplete = true
			return
		}
		remaining -= *n
	}
	v.latest = usage.Usage{InputTokens: *step.Input, CacheReadInputTokens: *step.Read, OutputTokens: *step.Output}
	v.total.InputTokens += *step.Input
	v.total.CacheReadInputTokens += *step.Read
	v.total.OutputTokens += *step.Output
	v.count++
}
