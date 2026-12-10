package claude

import "testing"

func TestClaudeQuotaMissingAndNullNeverBecomeZero(t *testing.T) {
	q, err := parseClaudeQuota([]byte(`{"subscription_type":"max","rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":0,"resets_at":"2026-01-01T04:00:00Z"},"seven_day":{"utilization":null}}}`))
	if err != nil || len(q.Windows) != 1 || q.Windows[0].UsedPercent != 0 || q.Windows[0].ResetsAt == 0 {
		t.Fatal(q, err)
	}
	q, err = parseClaudeQuota([]byte(`{"subscription_type":null,"rate_limits_available":false,"rate_limits":null}`))
	if err != nil || q.Status != "unsupported" || len(q.Windows) != 0 {
		t.Fatal(q, err)
	}
	if q.AuthMode == "api" {
		t.Fatal("unavailable allowance misclassified as API")
	}
	q, err = parseClaudeQuota([]byte(`{"auth_mode":"api","subscription_type":null,"rate_limits_available":false,"rate_limits":null}`))
	if err != nil || q.AuthMode != "api" || q.Status != "unsupported" {
		t.Fatal(q, err)
	}
	if _, err = parseClaudeQuota([]byte(`{"rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":-1}}}`)); err == nil {
		t.Fatal("invalid reading accepted")
	}
}

func TestClaudeQuotaSupportsAdditiveModelScopes(t *testing.T) {
	q, err := parseClaudeQuota([]byte(`{"subscription_type":"max","rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":12},"seven_day":{"utilization":34},"model_scoped":[{"display_name":"Other Model","utilization":56,"resets_at":null}],"extra_usage":{"is_enabled":true,"utilization":23}}}`))
	if err != nil || len(q.Windows) != 3 || q.Windows[2].Scope != "Other Model" {
		t.Fatal(q, err)
	}
}
