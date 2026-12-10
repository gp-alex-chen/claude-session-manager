package provider

import "context"

type ReviewModel struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Efforts []string `json:"efforts"`
	// Only exact variants returned by the native catalog may be selected.
	EffortModels map[string]string `json:"effortModels,omitempty"`
}
type ReviewModelSource interface {
	ListReviewModels(context.Context) ([]ReviewModel, error)
}
