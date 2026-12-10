package provider

import (
	"context"
	"io"
	"reflect"
	"strings"
	"testing"
)

func TestReviewModelCatalogCodexUsesNativeVisibleModelsAndEfforts(t *testing.T) {
	f := &rpcFixture{Reader: strings.NewReader(`{"id":1,"result":{}}
{"id":2,"result":{"data":[{"id":"internal-key","model":"native-model","displayName":"Native Model","supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"high"}]},{"model":"hidden","hidden":true}],"nextCursor":"next"}}
{"id":3,"result":{"data":[{"model":"other","displayName":"Other","supportedReasoningEfforts":[]}],"nextCursor":null}}
`)}
	source := &CodexRPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
	models, err := source.ListReviewModels(context.Background())
	if err != nil || len(models) != 2 || models[0].ID != "native-model" || !reflect.DeepEqual(models[0].Efforts, []string{"low", "high"}) {
		t.Fatal(models, err)
	}
	methods := []string{}
	for _, req := range f.requests {
		methods = append(methods, req["method"].(string))
	}
	if !reflect.DeepEqual(methods, []string{"initialize", "initialized", "model/list", "model/list"}) || !f.closed {
		t.Fatal(methods, f.closed)
	}
}

func TestReviewModelCatalogAntigravityGroupsNativeBudgetVariants(t *testing.T) {
	models, err := parseAntigravityReviewModels([]byte("\x1b[32mgemini-4-neon-xhigh\x1b[0m  Gemini 4 Neon (XHigh)\r\ngemini-4-neon-high  Gemini 4 Neon (High)\ngemini-4-neon-low  Gemini 4 Neon (Low)\ngemini-pro-orchestrator  Orchestrator (Carbon)\n"))
	if err != nil || len(models) != 2 || models[0].Name != "Gemini 4 Neon" || models[0].EffortModels["high"] != "gemini-4-neon-high" || !reflect.DeepEqual(models[0].Efforts, []string{"low", "high", "xhigh"}) {
		t.Fatal(models, err)
	}
	if len(models[1].Efforts) != 0 {
		t.Fatal("Orchestrator effort must stay default", models[1])
	}
	if _, err = parseAntigravityReviewModels([]byte("Please log in\n")); err == nil {
		t.Fatal("unrecognized output accepted as models")
	}
}

func TestReviewModelCatalogClaudeHasSelectableNativeAliases(t *testing.T) {
	models, err := (&ClaudeAdapter{}).ListReviewModels(context.Background())
	if err != nil || len(models) < 3 {
		t.Fatal(models, err)
	}
	ids := []string{}
	for _, model := range models {
		ids = append(ids, model.ID)
	}
	if !reflect.DeepEqual(ids, []string{"opus", "sonnet", "haiku"}) {
		t.Fatal(ids)
	}
}

func TestReviewModelCatalogRejectsMissingDataAndPaginationLoops(t *testing.T) {
	for _, body := range []string{
		"{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{}}\n",
		"{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{\"data\":[],\"nextCursor\":\"same\"}}\n{\"id\":3,\"result\":{\"data\":[],\"nextCursor\":\"same\"}}\n",
	} {
		f := &rpcFixture{Reader: strings.NewReader(body)}
		source := &CodexRPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
		if _, err := source.ListReviewModels(context.Background()); err == nil || !f.closed {
			t.Fatal("invalid model result accepted or connection leaked", err, f.closed)
		}
	}
	output := newBoundedBuffer(1<<20, "模型列表输出超过限制")
	if _, err := output.Write(make([]byte, (1<<20)+1)); err == nil {
		t.Fatal("oversized output accepted")
	}
}

func TestReviewModelOutputCannotBypassLimitWithIOCopy(t *testing.T) {
	output := newBoundedBuffer(1<<20, "模型列表输出超过限制")
	// Hide the source's WriterTo to exercise the destination's ReaderFrom.
	src := struct{ io.Reader }{strings.NewReader(strings.Repeat("x", (1<<20)+1))}
	if _, err := io.Copy(output, src); err == nil || err.Error() != "模型列表输出超过限制" || len(output.Bytes()) > 1<<20 {
		t.Fatal("io.Copy bypassed the output limit")
	}
}

func TestReviewModelCatalogPreservesIndependentNativeModels(t *testing.T) {
	models, err := parseAntigravityReviewModels([]byte("custom-model-high  Custom Model\ngemini-native-high  Native One (High)\ngemini-native-low  Different Name (Low)\n"))
	if err != nil || len(models) != 3 || models[0].ID != "custom-model-high" || len(models[0].EffortModels) != 0 {
		t.Fatal(models, err)
	}
}

func TestReviewNativeAntigravityBudgetIsNotOverriddenTwice(t *testing.T) {
	args, err := ReviewArguments(Antigravity, nil, "gemini-native-high", "high", "检查", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, arg := range args {
		if arg == "--effort" {
			t.Fatal("native budget overridden", args)
		}
	}
	if args[1] != "gemini-native-high" {
		t.Fatal(args)
	}
}
