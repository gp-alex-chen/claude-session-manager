package reviewfs

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"strings"
	"unicode/utf8"
)

const ReportReceiptName = "report.ready.json"

const maxReceiptBytes = 1024

// ReportPublication contains the digest of the explicitly published bytes.
// Body is only set after the associated report has been verified. Keeping the
// digest even for a mismatched report also permits silent startup recovery.
type ReportPublication struct {
	SHA256 string
	Body   string
}

func readSmallFile(dir *Dir, name string, limit int64) ([]byte, error) {
	file, err := dir.OpenFile(name, false)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() > limit {
		return nil, nil
	}
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || int64(len(data)) > limit {
		return nil, err
	}
	return data, nil
}

func readReceipt(dir *Dir, id string) (string, error) {
	data, err := readSmallFile(dir, ReportReceiptName, maxReceiptBytes)
	if err != nil || len(data) == 0 {
		return "", err
	}
	var receipt struct {
		ReviewID string `json:"reviewId"`
		SHA256   string `json:"sha256"`
	}
	if !utf8.Valid(data) || json.Unmarshal(bytes.TrimPrefix(data, []byte("\ufeff")), &receipt) != nil || receipt.ReviewID != id || len(receipt.SHA256) != sha256.Size*2 {
		return "", nil
	}
	if _, err = hex.DecodeString(receipt.SHA256); err != nil {
		return "", nil
	}
	return strings.ToLower(receipt.SHA256), nil
}

// ReadReportPublication reads only the two fixed names inside an already
// checked, pinned review directory. A receipt can never redirect the read.
// Normal writes, incomplete JSON, and mismatched versions are not deliveries.
func ReadReportPublication(dir *Dir, id string) (ReportPublication, error) {
	digest, err := readReceipt(dir, id)
	publication := ReportPublication{SHA256: digest}
	if err != nil || digest == "" {
		return publication, err
	}
	data, err := readSmallFile(dir, "report.md", maxReportBytes)
	if err != nil || len(data) == 0 || !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return publication, err
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != digest {
		return publication, nil
	}
	body := strings.TrimPrefix(string(data), "\ufeff")
	if strings.TrimSpace(body) == "" {
		return publication, nil
	}
	// A later publication may have replaced the receipt while we read the
	// report; only commit a version whose receipt still agrees.
	if current, err := readReceipt(dir, id); err != nil || current != digest {
		return publication, err
	}
	if err = dir.CheckLocation(); err != nil {
		return publication, err
	}
	publication.Body = body
	return publication, nil
}
