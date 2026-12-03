package app

import "testing"

func TestReviewModelsBindingUsesRequestedProvider(t *testing.T) {
	a, _, _, _ := testApp(t)
	models, err := a.ListReviewModels("claude")
	if err != nil || len(models) != 3 || models[0].ID != "opus" {
		t.Fatal(models, err)
	}
	if _, err = a.ListReviewModels("unknown"); err == nil {
		t.Fatal("unknown Agent accepted")
	}
}
