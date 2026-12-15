package app

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
	codexprovider "github.com/gp-alex-chen/claude-session-manager/internal/provider/codex"
	"github.com/gp-alex-chen/claude-session-manager/internal/reviewfs"
)

const (
	maxRefMarkdownBodyBytes = 160 << 10
	maxRefMessageBytes      = 16 << 10
	maxRefOutlineEntries    = 80
	maxRefOutlineRunes      = 90
)

// SessionReferenceExport describes a locally generated Markdown snapshot of an
// arbitrary agent session written into the target terminal's .theone/refs/ folder.
type SessionReferenceExport struct {
	Provider  string `json:"provider"`
	AgentName string `json:"agentName"`
	SessionID string `json:"sessionId"`
	Key       string `json:"key"`
	Name      string `json:"name"`
	SourceDir string `json:"sourceDir"`
	Path      string `json:"path"`
	TurnCount int    `json:"turnCount"`
	Truncated bool   `json:"truncated"`
}

// ReferenceCodexSession grants only the explicit source->target reference.
// Reading and sending use native tools scoped to this runtime and identity.
func (a *App) ReferenceCodexSession(token, key string) (provider.SessionReference, error) {
	ref, err := provider.DecodeKey(key)
	if err != nil {
		return provider.SessionReference{}, err
	}
	if ref.Provider != provider.Codex {
		return provider.SessionReference{}, errors.New("目前只支持 Codex 会话之间引用")
	}
	if a.terms == nil || !a.terms.IsRunning(token) {
		return provider.SessionReference{}, errors.New("当前终端已关闭")
	}
	p, err := a.providers.Lookup(provider.Codex)
	if err != nil {
		return provider.SessionReference{}, err
	}
	live, ok := p.(*codexprovider.Live)
	if !ok {
		return provider.SessionReference{}, errors.New("当前 Codex 不支持会话引用")
	}
	return live.ReferenceSession(a.runtimeContext(), token, ref.ID)
}

// ExportSessionReference exports a plain-text multi-turn Markdown snapshot of
// any supported agent session into the live target terminal's .theone/refs/
// directory without invoking any model.
func (a *App) ExportSessionReference(token, key, sourceDir, sourceName string) (SessionReferenceExport, error) {
	if a.terms == nil {
		return SessionReferenceExport{}, errors.New("当前终端已关闭")
	}
	targetDir, ok := a.terms.Dir(token)
	if !ok {
		return SessionReferenceExport{}, errors.New("当前终端已关闭")
	}
	targetDir = strings.TrimSpace(targetDir)
	if !filepath.IsAbs(targetDir) {
		return SessionReferenceExport{}, errors.New("当前终端工作目录无效")
	}
	ref, err := provider.DecodeKey(key)
	if err != nil {
		return SessionReferenceExport{}, err
	}
	p, err := a.providers.Lookup(ref.Provider)
	if err != nil {
		return SessionReferenceExport{}, err
	}
	if err := p.ValidateSessionID(ref.ID); err != nil {
		return SessionReferenceExport{}, err
	}
	reader, ok := p.(provider.ConversationReader)
	if !ok {
		return SessionReferenceExport{}, fmt.Errorf("%s 暂不支持会话记录导出", p.Descriptor().Name)
	}
	cleanedSourceDir := strings.TrimSpace(sourceDir)
	if cleanedSourceDir != "" {
		cleanedSourceDir = filepath.Clean(cleanedSourceDir)
	}
	transcript, err := reader.ReadConversationTranscript(a.runtimeContext(), ref.ID, cleanedSourceDir)
	if err != nil {
		return SessionReferenceExport{}, err
	}
	turns := groupConversationTurns(transcript.Messages)
	if len(turns) == 0 {
		return SessionReferenceExport{}, errors.New("源会话暂无可导出的对话内容")
	}
	agentName := strings.TrimSpace(p.Descriptor().Name)
	if agentName == "" {
		agentName = string(ref.Provider)
	}
	displayName := sanitizeSingleLine(sourceName, 120)
	if displayName == "" {
		displayName = fallbackSessionReferenceName(turns, ref.ID)
	}
	canonicalKey, err := provider.EncodeKey(ref)
	if err != nil {
		return SessionReferenceExport{}, err
	}
	body, truncated := formatSessionReferenceMarkdown(sessionRefDocMeta{
		AgentName: agentName,
		SessionID: ref.ID,
		Name:      displayName,
		SourceDir: cleanedSourceDir,
		Exported:  time.Now(),
	}, turns, transcript.Truncated)
	fileName := fmt.Sprintf("%s-%s.md", ref.Provider, ref.ID)
	path, err := reviewfs.WriteRef(targetDir, fileName, body)
	if err != nil {
		return SessionReferenceExport{}, err
	}
	return SessionReferenceExport{
		Provider:  string(ref.Provider),
		AgentName: agentName,
		SessionID: ref.ID,
		Key:       canonicalKey,
		Name:      displayName,
		SourceDir: cleanedSourceDir,
		Path:      path,
		TurnCount: len(turns),
		Truncated: truncated,
	}, nil
}

type sessionRefDocMeta struct {
	AgentName string
	SessionID string
	Name      string
	SourceDir string
	Exported  time.Time
}

type conversationTurn struct {
	Index      int
	User       string
	Assistants []string
}

func groupConversationTurns(messages []provider.ConversationMessage) []conversationTurn {
	var turns []conversationTurn
	for _, msg := range messages {
		text := strings.TrimSpace(msg.Text)
		if text == "" {
			continue
		}
		switch msg.Role {
		case "user":
			turns = append(turns, conversationTurn{Index: len(turns) + 1, User: text})
		case "assistant":
			if len(turns) == 0 {
				turns = append(turns, conversationTurn{Index: 1, Assistants: []string{text}})
			} else {
				turns[len(turns)-1].Assistants = append(turns[len(turns)-1].Assistants, text)
			}
		}
	}
	return turns
}

func fallbackSessionReferenceName(turns []conversationTurn, id string) string {
	for _, turn := range turns {
		if line := firstSummaryLine(turn.User, 48); line != "" {
			return line
		}
	}
	if len(id) > 8 {
		return id[:8]
	}
	return id
}

func sanitizeSingleLine(raw string, maxRunes int) string {
	var b strings.Builder
	prevSpace := false
	for _, r := range strings.TrimSpace(raw) {
		if r == '\r' || r == '\n' || r == '\t' || unicode.IsSpace(r) {
			if !prevSpace {
				b.WriteByte(' ')
				prevSpace = true
			}
			continue
		}
		if unicode.IsControl(r) {
			continue
		}
		b.WriteRune(r)
		prevSpace = false
	}
	out := strings.TrimSpace(b.String())
	runes := []rune(out)
	if maxRunes > 0 && len(runes) > maxRunes {
		return strings.TrimSpace(string(runes[:maxRunes])) + "…"
	}
	return out
}

func firstSummaryLine(text string, maxRunes int) string {
	for _, line := range strings.Split(text, "\n") {
		if clean := sanitizeSingleLine(line, maxRunes); clean != "" {
			return clean
		}
	}
	return ""
}

func boundMessageUTF8(text string, maxBytes int) (string, bool) {
	if len(text) <= maxBytes {
		return text, false
	}
	cut := text[:maxBytes]
	for len(cut) > 0 && !utf8.ValidString(cut) {
		cut = cut[:len(cut)-1]
	}
	return strings.TrimRight(cut, " \t\r\n") + "\n\n…（本条消息过长，已截断）", true
}

func renderTurnBlock(turn conversationTurn, maxMsgBytes int) (string, bool) {
	var b strings.Builder
	truncated := false
	fmt.Fprintf(&b, "## 第 %d 轮\n\n", turn.Index)
	if turn.User != "" {
		userText, cut := boundMessageUTF8(turn.User, maxMsgBytes)
		truncated = truncated || cut
		b.WriteString("### 用户\n\n")
		b.WriteString(userText)
		b.WriteString("\n\n")
	}
	if len(turn.Assistants) > 0 {
		combined := strings.Join(turn.Assistants, "\n\n")
		assistantText, cut := boundMessageUTF8(combined, maxMsgBytes)
		truncated = truncated || cut
		b.WriteString("### 助手\n\n")
		b.WriteString(assistantText)
		b.WriteString("\n\n")
	}
	return b.String(), truncated
}

func formatSessionReferenceMarkdown(meta sessionRefDocMeta, turns []conversationTurn, sourceTruncated bool) (string, bool) {
	return formatSessionReferenceMarkdownWithBudget(meta, turns, sourceTruncated, maxRefMarkdownBodyBytes, maxRefMessageBytes)
}

func formatSessionReferenceMarkdownWithBudget(meta sessionRefDocMeta, turns []conversationTurn, sourceTruncated bool, bodyBudget, msgBudget int) (string, bool) {
	rendered := make([]string, len(turns))
	truncated := sourceTruncated
	totalBodyBytes := 0
	for i, turn := range turns {
		block, cut := renderTurnBlock(turn, msgBudget)
		rendered[i] = block
		totalBodyBytes += len(block)
		if cut {
			truncated = true
		}
	}

	var headIndices, tailIndices []int
	omittedStart, omittedEnd := 0, 0
	if totalBodyBytes <= bodyBudget {
		for i := range turns {
			headIndices = append(headIndices, i)
		}
	} else {
		truncated = true
		headBudget := bodyBudget / 4
		headBytes := 0
		headEnd := 0
		for i := 0; i < len(turns); i++ {
			blockLen := len(rendered[i])
			if len(headIndices) > 0 && headBytes+blockLen > headBudget {
				break
			}
			if blockLen > bodyBudget {
				break
			}
			headIndices = append(headIndices, i)
			headBytes += blockLen
			headEnd = i + 1
		}
		tailBytes := 0
		for i := len(turns) - 1; i >= headEnd; i-- {
			blockLen := len(rendered[i])
			if headBytes+tailBytes+blockLen > bodyBudget {
				break
			}
			tailIndices = append(tailIndices, i)
			tailBytes += blockLen
		}
		for l, r := 0, len(tailIndices)-1; l < r; l, r = l+1, r-1 {
			tailIndices[l], tailIndices[r] = tailIndices[r], tailIndices[l]
		}
		if len(headIndices) == 0 && len(tailIndices) == 0 {
			last := len(turns) - 1
			cut, _ := boundMessageUTF8(rendered[last], bodyBudget)
			rendered[last] = cut + "\n\n"
			tailIndices = []int{last}
		}
		firstTail := len(turns)
		if len(tailIndices) > 0 {
			firstTail = tailIndices[0]
		}
		if headEnd < firstTail {
			omittedStart = turns[headEnd].Index
			omittedEnd = turns[firstTail-1].Index
		}
	}

	var b strings.Builder
	fmt.Fprintf(&b, "# 引用会话快照：%s\n\n", meta.Name)
	fmt.Fprintf(&b, "- **Agent**：%s\n", meta.AgentName)
	fmt.Fprintf(&b, "- **会话 ID**：`%s`\n", meta.SessionID)
	if meta.SourceDir != "" {
		fmt.Fprintf(&b, "- **原项目目录**：`%s`\n", meta.SourceDir)
	}
	fmt.Fprintf(&b, "- **导出时间**：%s\n", meta.Exported.Format("2006-01-02 15:04:05"))
	if truncated {
		fmt.Fprintf(&b, "- **导出范围**：已裁剪（共 %d 轮，保留首尾核心内容）\n", len(turns))
	} else {
		fmt.Fprintf(&b, "- **导出范围**：完整（共 %d 轮）\n", len(turns))
	}
	b.WriteString("- **说明**：由 TheOne 本地规则从原生记录提取，仅保留用户与助手纯文本对话，已过滤工具输出与思考过程。\n\n")

	writeOutline(&b, turns)
	b.WriteString("---\n\n")
	for _, idx := range headIndices {
		b.WriteString(rendered[idx])
	}
	if omittedStart > 0 && omittedEnd >= omittedStart {
		fmt.Fprintf(&b, "> *……已省略中间第 %d–%d 轮（共 %d 轮）以控制快照体积……*\n\n", omittedStart, omittedEnd, omittedEnd-omittedStart+1)
	}
	for _, idx := range tailIndices {
		b.WriteString(rendered[idx])
	}
	return strings.TrimRight(b.String(), "\n") + "\n", truncated
}

func writeOutline(b *strings.Builder, turns []conversationTurn) {
	b.WriteString("## 对话轮次目录\n\n")
	appendEntry := func(turn conversationTurn) {
		summary := firstSummaryLine(turn.User, maxRefOutlineRunes)
		if summary == "" && len(turn.Assistants) > 0 {
			summary = "（助手回复）" + firstSummaryLine(turn.Assistants[0], maxRefOutlineRunes)
		}
		if summary == "" {
			summary = "（无文本摘要）"
		}
		fmt.Fprintf(b, "%d. %s\n", turn.Index, summary)
	}
	if len(turns) <= maxRefOutlineEntries {
		for _, turn := range turns {
			appendEntry(turn)
		}
		b.WriteByte('\n')
		return
	}
	headCount := maxRefOutlineEntries / 2
	tailCount := maxRefOutlineEntries - headCount
	for i := 0; i < headCount; i++ {
		appendEntry(turns[i])
	}
	fmt.Fprintf(b, "- *……省略第 %d–%d 轮目录……*\n", turns[headCount].Index, turns[len(turns)-tailCount-1].Index)
	for i := len(turns) - tailCount; i < len(turns); i++ {
		appendEntry(turns[i])
	}
	b.WriteByte('\n')
}
