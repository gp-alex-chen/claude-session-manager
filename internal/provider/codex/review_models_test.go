package codex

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
	source := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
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

func TestReviewModelCatalogRejectsMissingDataAndPaginationLoops(t *testing.T) {
	for _, body := range []string{
		"{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{}}\n",
		"{\"id\":1,\"result\":{}}\n{\"id\":2,\"result\":{\"data\":[],\"nextCursor\":\"same\"}}\n{\"id\":3,\"result\":{\"data\":[],\"nextCursor\":\"same\"}}\n",
	} {
		f := &rpcFixture{Reader: strings.NewReader(body)}
		source := &RPC{Open: func(context.Context) (io.ReadWriteCloser, error) { return f, nil }}
		if _, err := source.ListReviewModels(context.Background()); err == nil || !f.closed {
			t.Fatal("invalid model result accepted or connection leaked", err, f.closed)
		}
	}
}
