package provider

import (
	"golang.org/x/sys/windows"
	"reflect"
	"strings"
	"testing"
)

func TestReviewArgumentsKeepPromptAsOneArgument(t *testing.T) {
	prompt := "中文审核\n\"quoted\" & echo bad %PATH% $(whoami) `x`"
	for _, id := range []ID{Claude, Codex, Antigravity} {
		args, err := ReviewArguments(id, []string{"--existing"}, "test-model", "high", prompt, "01900000-0000-7000-8000-000000000001")
		if err != nil {
			t.Fatal(err)
		}
		if args[len(args)-1] != prompt || args[0] != "--existing" {
			t.Fatalf("%s %+v", id, args)
		}
		if id == Codex && !reflect.DeepEqual(args[3:5], []string{"-c", "model_reasoning_effort=\"high\""}) {
			t.Fatalf("%+v", args)
		}
	}
}

func TestReviewNativeCommandLinePreservesExactArgv(t *testing.T) {
	args := []string{"--model", "fixture", "--", "中文审核\n\"quoted\" \\ & echo nope %PATH% $(never) `literal`"}
	command, err := ReviewCommandLine(ReviewLaunch{Executable: `C:\fixture & %literal%\agent.exe`, Args: args})
	if err != nil {
		t.Fatal(err)
	}
	actual, err := windows.DecomposeCommandLine(command)
	if err != nil || !reflect.DeepEqual(actual, append([]string{`C:\fixture & %literal%\agent.exe`}, args...)) {
		t.Fatal(actual, err)
	}
}

func TestReviewRejectsEncodedWindowsCommandLimit(t *testing.T) {
	if _, err := ReviewCommandLine(ReviewLaunch{Executable: "agent.exe", Args: []string{strings.Repeat(`\"`, 17000)}}); err == nil {
		t.Fatal("escaped command exceeded Windows limit")
	}
}
func TestReviewArgumentsRejectInvalidConfiguration(t *testing.T) {
	for _, v := range []struct {
		id            ID
		model, effort string
	}{{"unknown", "", ""}, {Claude, "-inject", ""}, {Codex, "", "max"}, {Antigravity, "line\nbreak", "high"}} {
		if _, err := ReviewArguments(v.id, nil, v.model, v.effort, "check", "id"); err == nil {
			t.Fatalf("accepted %+v", v)
		}
	}
}
