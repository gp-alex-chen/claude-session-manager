package state

import (
	"encoding/json"
	"errors"
	"math"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"time"
)

var preferenceKeys = map[string]bool{
	"ui-theme": true, "ui-animations": true, "term-theme": true, "term-font-size": true,
	"terminal-layout-mode": true, "terminal-layout-split-ratios": true,
	"update-last-check-date":  true,
	"session-provider-filter": true, "quota-source": true,
	"sidebar-width": true, "sidebar-collapsed": true,
}

var providerFilterIDPattern = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)

// Validate renderer settings before storing them in the shared JSON document.
func normalizePreference(key, value string) (string, bool) {
	if len(value) > 64<<10 {
		return "", false
	}
	switch key {
	case "sidebar-width":
		n, err := strconv.ParseFloat(value, 64)
		if err != nil || math.IsNaN(n) || math.IsInf(n, 0) {
			return "", false
		}
		return strconv.Itoa(int(math.Max(220, math.Min(360, math.Floor(n+0.5))))), true
	case "sidebar-collapsed", "ui-animations":
		return value, value == "true" || value == "false"
	case "quota-source":
		return value, value == "auto" || value == "codex" || value == "claude"
	case "session-provider-filter":
		var ids []string
		if json.Unmarshal([]byte(value), &ids) != nil || len(ids) == 0 || len(ids) > 32 {
			return "", false
		}
		unique := make(map[string]bool)
		for _, id := range ids {
			if !providerFilterIDPattern.MatchString(id) {
				return "", false
			}
			unique[id] = true
		}
		ids = make([]string, 0, len(unique))
		for id := range unique {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		data, _ := json.Marshal(ids)
		return string(data), true
	case "ui-theme":
		return value, value == "light" || value == "dark"
	case "term-theme":
		return value, map[string]bool{"claude": true, "dracula": true, "onedark": true, "solarized": true, "nord": true, "solarizedlight": true, "onelight": true, "githublight": true}[value]
	case "term-font-size":
		n, err := strconv.ParseFloat(value, 64)
		if err != nil || math.IsNaN(n) || math.IsInf(n, 0) {
			return "", false
		}
		return strconv.Itoa(int(math.Max(10, math.Min(24, math.Floor(n+0.5))))), true
	case "terminal-layout-mode":
		return value, map[string]bool{"single": true, "split-rows-2": true, "split-cols-2": true, "split-main-left-3": true, "grid-2x2": true}[value]
	case "terminal-layout-split-ratios":
		var ratios map[string]map[string]struct {
			First float64 `json:"first"`
		}
		if json.Unmarshal([]byte(value), &ratios) != nil || ratios == nil {
			return "", false
		}
		for mode, axes := range ratios {
			if _, ok := normalizePreference("terminal-layout-mode", mode); !ok {
				delete(ratios, mode)
				continue
			}
			for axis, pair := range axes {
				if axis != "vertical" && axis != "horizontal" {
					delete(axes, axis)
					continue
				}
				pair.First = math.Max(0.16, math.Min(0.84, pair.First))
				axes[axis] = pair
			}
		}
		data, _ := json.Marshal(ratios)
		return string(data), true
	case "update-last-check-date":
		_, err := time.Parse("2006-01-02", value)
		return value, err == nil
	}
	return "", false
}

func (s *Store) Preferences() (map[string]string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.preferencesLocked()
}

func (s *Store) preferencesLocked() (map[string]string, error) {
	values := map[string]string{}
	_, err := loadJSON(filepath.Join(s.dir, "preferences.json"), &values)
	if values == nil {
		values = map[string]string{}
	}
	return values, err
}

// Patch one key, preserving other keys changed by another application instance.
func (s *Store) SetPreference(key, value string) error {
	normalized, valid := normalizePreference(key, value)
	if !preferenceKeys[key] || !valid {
		return errors.New("invalid application preference")
	}
	return updateJSONDocument(s, ".preferences.lock", "preferences.json", s.preferencesLocked, func(values *map[string]string) error {
		(*values)[key] = normalized
		return nil
	})
}
