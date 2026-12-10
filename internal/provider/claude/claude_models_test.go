package claude

import (
	"context"
	"reflect"
	"testing"
)

func TestReviewModelCatalogClaudeHasSelectableNativeAliases(t *testing.T) {
	models, err := (&Adapter{}).ListReviewModels(context.Background())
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
