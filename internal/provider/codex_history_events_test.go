package provider

import (
	"context"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"
)

func TestCodexHistoryConnectionObservesOnlyCatalogChanges(t *testing.T) {
	stream := &rpcFixture{Reader: strings.NewReader(`{"id":1,"result":{}}
{"method":"thread/started","params":{"thread":{"id":"01900000-0000-7000-8000-000000000001","ephemeral":true}}}
{"method":"thread/started","params":{"thread":{"id":"01900000-0000-7000-8000-000000000001","parentThreadId":"parent"}}}
{"method":"thread/status/changed","params":{"threadId":"01900000-0000-7000-8000-000000000001"}}
{"method":"thread/name/updated","params":{"threadId":"01900000-0000-7000-8000-000000000001","threadName":"Updated"}}
{"id":40,"method":"thread/archived","params":{"threadId":"01900000-0000-7000-8000-000000000001"}}
{"method":"thread/archived","params":{"threadId":"01900000-0000-7000-8000-000000000001"}}
`)}
	changes := 0
	err := readCodexHistoryEvents(context.Background(), stream, func() { changes++ })
	if !errors.Is(err, io.EOF) || !stream.closed || changes != 3 {
		t.Fatalf("observed changes=%d, closed=%v, error=%v", changes, stream.closed, err)
	}
	var methods []string
	for _, request := range stream.requests {
		methods = append(methods, request["method"].(string))
	}
	if !reflect.DeepEqual(methods, []string{"initialize", "initialized"}) {
		t.Fatalf("history observer sent %v", methods)
	}
}
