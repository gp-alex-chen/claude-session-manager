package reviewfs

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"strings"
	"time"
	"unicode/utf8"
)

const ReportReceiptName = "report.ready.json"

const maxReceiptBytes = 1024

// ReportPublication contains the digest of the explicitly published bytes.
// Body is only set after the associated report has been verified. Keeping the
// digest even for a mismatched legacy receipt also permits silent startup recovery.
type ReportPublication struct {
	SHA256 string
	Body   string
}

type parsedReceipt struct {
	present bool
	sha256  string // set only for legacy receipts that explicitly supply sha256
	modTime time.Time
}

func readSmallFileWithInfo(dir *Dir, name string, limit int64) ([]byte, os.FileInfo, error) {
	file, err := dir.OpenFile(name, false)
	if os.IsNotExist(err) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > limit {
		return nil, nil, nil
	}
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || int64(len(data)) > limit {
		return nil, nil, err
	}
	return data, info, nil
}

func statRegularFile(dir *Dir, name string) (os.FileInfo, error) {
	file, err := dir.OpenFile(name, false)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil, err
	}
	return info, nil
}

func readReceipt(dir *Dir, id string) (parsedReceipt, error) {
	data, info, err := readSmallFileWithInfo(dir, ReportReceiptName, maxReceiptBytes)
	if err != nil || len(data) == 0 || info == nil {
		return parsedReceipt{}, err
	}
	var receipt struct {
		ReviewID string `json:"reviewId"`
		SHA256   string `json:"sha256"`
		Ready    *bool  `json:"ready"`
	}
	if !utf8.Valid(data) || json.Unmarshal(bytes.TrimPrefix(data, []byte("\ufeff")), &receipt) != nil || receipt.ReviewID != id {
		return parsedReceipt{}, nil
	}
	if receipt.Ready != nil && !*receipt.Ready {
		return parsedReceipt{}, nil
	}
	digest := ""
	if receipt.SHA256 != "" {
		if len(receipt.SHA256) != sha256.Size*2 {
			return parsedReceipt{}, nil
		}
		if _, err = hex.DecodeString(receipt.SHA256); err != nil {
			return parsedReceipt{}, nil
		}
		digest = strings.ToLower(receipt.SHA256)
	}
	return parsedReceipt{present: true, sha256: digest, modTime: info.ModTime()}, nil
}

// ReadReportPublication reads only the two fixed names inside an already
// checked, pinned review directory. A receipt can never redirect the read.
// Minimal receipts ({"reviewId": "..."}) are verified against report.md's
// modification time and hashed internally by TheOne; legacy receipts that
// explicitly carry "sha256" continue to enforce exact byte-hash equality.
func ReadReportPublication(dir *Dir, id string) (ReportPublication, error) {
	receipt, err := readReceipt(dir, id)
	publication := ReportPublication{SHA256: receipt.sha256}
	if err != nil || !receipt.present {
		return publication, err
	}
	data, reportInfo, err := readSmallFileWithInfo(dir, "report.md", maxReportBytes)
	if err != nil || len(data) == 0 || reportInfo == nil || !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return publication, err
	}
	sum := sha256.Sum256(data)
	actual := hex.EncodeToString(sum[:])
	if receipt.sha256 != "" {
		if actual != receipt.sha256 {
			return publication, nil
		}
	} else if receipt.modTime.Before(reportInfo.ModTime()) {
		return publication, nil
	}
	body := strings.TrimPrefix(string(data), "\ufeff")
	if strings.TrimSpace(body) == "" {
		return publication, nil
	}
	// A later publication or edit may have replaced the receipt or report while
	// we read; only commit a version whose receipt and report still agree.
	current, err := readReceipt(dir, id)
	if err != nil || !current.present || current.sha256 != receipt.sha256 || !current.modTime.Equal(receipt.modTime) {
		return publication, err
	}
	if receipt.sha256 == "" {
		latestReport, err := statRegularFile(dir, "report.md")
		if err != nil || latestReport == nil || latestReport.Size() != reportInfo.Size() || !latestReport.ModTime().Equal(reportInfo.ModTime()) {
			return publication, err
		}
	}
	if err = dir.CheckLocation(); err != nil {
		return publication, err
	}
	publication.SHA256 = actual
	publication.Body = body
	return publication, nil
}
