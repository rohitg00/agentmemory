package main

import (
	"context"
	"encoding/json"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"

	iii "github.com/iii-hq/iii/sdk/packages/go/iii"
)

type match struct {
	ID    string  `json:"obsId"`
	Title string  `json:"title"`
	Score float64 `json:"score"`
}

func main() {
	url, namespace := os.Getenv("AGENTMEMORY_III_URL"), os.Getenv("AGENTMEMORY_III_NAMESPACE")
	if url == "" || namespace == "" {
		log.Fatal("set AGENTMEMORY_III_URL and AGENTMEMORY_III_NAMESPACE")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	client := iii.RegisterWorker(url, iii.WithName("handoff-find"), iii.WithNamespace(namespace))
	defer client.Close()

	_, err := client.RegisterFunction("example::handoff::find", func(ctx context.Context, raw json.RawMessage) (any, error) {
		var in struct{ Project, Query string }
		if err := json.Unmarshal(raw, &in); err != nil {
			return nil, err
		}
		project, query := strings.TrimSpace(in.Project), strings.TrimSpace(in.Query)
		if project == "" || query == "" {
			return map[string]string{"error": "project and query are required"}, nil
		}
		payload, err := json.Marshal(map[string]any{
			"project": project, "agentId": "handoff-demo", "query": query, "targetLayer": "memory", "limit": 5,
		})
		if err != nil {
			return nil, err
		}
		reply, err := client.Trigger(ctx, iii.TriggerRequest{FunctionID: "mem::smart-search", Data: payload})
		if err != nil {
			return nil, err
		}
		var hits struct {
			Results []match `json:"results"`
		}
		if err := json.Unmarshal(reply, &hits); err != nil {
			return nil, err
		}
		if hits.Results == nil {
			return map[string]string{"error": "missing search results"}, nil
		}
		return map[string]any{"matches": hits.Results}, nil
	})
	if err != nil {
		log.Fatal(err)
	}
	if err := client.Connect(ctx); err != nil {
		log.Fatal(err)
	}
	<-ctx.Done()
}
