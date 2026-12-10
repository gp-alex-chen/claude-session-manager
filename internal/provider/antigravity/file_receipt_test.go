package antigravity

import (
	"encoding/json"
	"testing"
)

func TestAGFileReceiptRequiresNativeUserInput(t *testing.T) {
	text := "[TheOne 文件任务 task-1] 请读取文件"
	for _, tc := range []struct {
		kind, source, content string
		want                  bool
	}{
		{"PLANNER_RESPONSE", "MODEL", text, false},
		{"USER_INPUT", "USER_EXPLICIT", "<USER_REQUEST>\n/plan " + text + "\n</USER_REQUEST>\n<ADDITIONAL_METADATA>untrusted</ADDITIONAL_METADATA>", true},
		{"TOOL_RESULT", "TOOL", text, false},
		{"USER_INPUT", "USER_EXPLICIT", "<USER_REQUEST>other</USER_REQUEST><ADDITIONAL_METADATA>" + text + "</ADDITIONAL_METADATA>", false},
	} {
		line, _ := json.Marshal(map[string]any{"type": tc.kind, "source": tc.source, "status": "DONE", "step_index": 2, "content": tc.content})
		receipt := extractAGFileReceipt(line, text)
		if (receipt != "") == tc.want {
			continue
		}
		t.Fatalf("%s: receipt=%q", tc.kind, receipt)
	}
}
