package antigravity

import (
	"reflect"
	"testing"

	"github.com/gp-alex-chen/claude-session-manager/internal/provider"
)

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

func TestReviewModelCatalogPreservesIndependentNativeModels(t *testing.T) {
	models, err := parseAntigravityReviewModels([]byte("custom-model-high  Custom Model\ngemini-native-high  Native One (High)\ngemini-native-low  Different Name (Low)\n"))
	if err != nil || len(models) != 3 || models[0].ID != "custom-model-high" || len(models[0].EffortModels) != 0 {
		t.Fatal(models, err)
	}
}

func TestReviewNativeAntigravityBudgetIsNotOverriddenTwice(t *testing.T) {
	args, err := provider.ReviewArguments(provider.Antigravity, nil, "gemini-native-high", "high", "检查", "")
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
