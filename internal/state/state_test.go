package state

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestCompatibleRoundTripPreservesAllFields(t *testing.T) {
	s := NewStore(t.TempDir())
	if err := s.Save(&FavState{Ids: []string{"favorite"}, Aliases: map[string]string{"old": "name"}, Hidden: []string{"hidden"}}); err != nil {
		t.Fatal(err)
	}
	if err := s.SetAlias("new", "alias"); err != nil {
		t.Fatal(err)
	}
	if err := s.SetHidden("archived", true); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveOpen([]string{"b", "a"}); err != nil {
		t.Fatal(err)
	}
	if err := s.SetShell("pwsh"); err != nil {
		t.Fatal(err)
	}

	got, err := s.Load()
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got.Ids, []string{"favorite"}) || got.Aliases["new"] != "alias" || !got.HiddenSet()["archived"] {
		t.Fatalf("state not preserved: %+v", got)
	}
	ids, err := s.LoadOpen()
	if err != nil || !reflect.DeepEqual(ids, []string{"a", "b"}) {
		t.Fatalf("open ids=%v err=%v", ids, err)
	}
	shell, err := s.Shell()
	if err != nil || shell != "pwsh" {
		t.Fatalf("shell=%q err=%v", shell, err)
	}

	var fav map[string]any
	b, _ := os.ReadFile(filepath.Join(s.dir, "favorites.json"))
	if err := json.Unmarshal(b, &fav); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"ids", "aliases", "hidden"} {
		if _, ok := fav[key]; !ok {
			t.Fatalf("favorites missing %s", key)
		}
	}
	var open map[string]any
	b, _ = os.ReadFile(filepath.Join(s.dir, "open-sessions.json"))
	if err := json.Unmarshal(b, &open); err != nil {
		t.Fatal(err)
	}
	if _, ok := open["ids"]; !ok {
		t.Fatal("open sessions missing ids")
	}
}

func TestMutationsAreConcurrentAndIdempotent(t *testing.T) {
	s := NewStore(t.TempDir())
	const n = 60
	var wg sync.WaitGroup
	wg.Add(n * 2)
	for i := 0; i < n; i++ {
		id := "alias-" + string(rune('a'+i%26)) + string(rune('0'+i/26))
		go func() {
			defer wg.Done()
			if err := s.SetAlias(id, "value"); err != nil {
				t.Errorf("alias: %v", err)
			}
		}()
		go func() {
			defer wg.Done()
			if err := s.SetHidden(id, true); err != nil {
				t.Errorf("hidden: %v", err)
			}
		}()
	}
	wg.Wait()
	got, err := s.Load()
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Aliases) != n || len(got.Hidden) != n {
		t.Fatalf("lost concurrent updates aliases=%d hidden=%d", len(got.Aliases), len(got.Hidden))
	}
	for i := 0; i < n; i++ {
		id := "same"
		if err := s.SetHidden(id, true); err != nil {
			t.Fatal(err)
		}
	}
	got, err = s.Load()
	if err != nil {
		t.Fatal(err)
	}
	count := 0
	for _, id := range got.Hidden {
		if id == "same" {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("duplicate hidden entries=%d", count)
	}
	if err := s.SetHidden("same", false); err != nil {
		t.Fatal(err)
	}
}

func TestSaveOpenSortsWithoutMutatingInput(t *testing.T) {
	s := NewStore(t.TempDir())
	input := []string{"b", "a", "c"}
	want := append([]string(nil), input...)
	if err := s.SaveOpen(input); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(input, want) {
		t.Fatalf("input mutated: %v", input)
	}
	got, err := s.LoadOpen()
	if err != nil || !reflect.DeepEqual(got, []string{"a", "b", "c"}) {
		t.Fatalf("got=%v err=%v", got, err)
	}
}

func TestCorruptFilesReturnSafeDefaultsAndErrors(t *testing.T) {
	s := NewStore(t.TempDir())
	if err := os.WriteFile(s.favPath(), []byte("{"), 0644); err != nil {
		t.Fatal(err)
	}
	fav, err := s.Load()
	if err == nil || fav == nil || fav.Aliases == nil {
		t.Fatalf("favorites corruption fav=%+v err=%v", fav, err)
	}
	if err := os.WriteFile(s.openPath(), []byte("{"), 0644); err != nil {
		t.Fatal(err)
	}
	ids, err := s.LoadOpen()
	if err == nil || ids != nil {
		t.Fatalf("open corruption ids=%v err=%v", ids, err)
	}
	if err := os.WriteFile(s.shellPath(), []byte("{"), 0644); err != nil {
		t.Fatal(err)
	}
	shell, err := s.Shell()
	if err == nil || shell != "cmd" {
		t.Fatalf("shell corruption shell=%q err=%v", shell, err)
	}
}

func TestMissingFilesReturnDefaultsWithoutErrors(t *testing.T) {
	s := NewStore(t.TempDir())
	fav, err := s.Load()
	if err != nil || fav == nil || fav.Aliases == nil {
		t.Fatalf("missing favorites fav=%+v err=%v", fav, err)
	}
	ids, err := s.LoadOpen()
	if err != nil || len(ids) != 0 {
		t.Fatalf("missing open ids=%v err=%v", ids, err)
	}
	shell, err := s.Shell()
	if err != nil || shell != "cmd" {
		t.Fatalf("missing shell=%q err=%v", shell, err)
	}
}

func TestAtomicWritesLeaveNoTemporaryFilesAndReportConflicts(t *testing.T) {
	dir := t.TempDir()
	s := NewStore(dir)
	if err := s.SetAlias("id", "name"); err != nil {
		t.Fatal(err)
	}
	if files, _ := filepath.Glob(filepath.Join(dir, ".state-*")); len(files) != 0 {
		t.Fatalf("temporary files remain: %v", files)
	}
	if err := os.Remove(s.favPath()); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(s.favPath(), 0755); err != nil {
		t.Fatal(err)
	}
	err := s.SetAlias("id", "new")
	if err == nil {
		t.Fatal("directory conflict should return error")
	}
	if files, _ := filepath.Glob(filepath.Join(dir, ".state-*")); len(files) != 0 {
		t.Fatalf("temporary files remain after failure: %v", files)
	}
	if err := os.Mkdir(s.shellPath(), 0755); err != nil {
		t.Fatal(err)
	}
	if err := s.SetShell("pwsh"); err == nil {
		t.Fatal("settings directory conflict should return error")
	}
	if files, _ := filepath.Glob(filepath.Join(dir, ".state-*")); len(files) != 0 {
		t.Fatalf("temporary files remain after atomic replace failure: %v", files)
	}
}

func TestProjectsRoundTripAndRestartRead(t *testing.T) {
	dir := t.TempDir()
	want := []string{filepath.Join(dir, "demo"), filepath.Join(dir, "docs")}
	store := NewStore(dir)
	if err := store.SaveProjects(want); err != nil {
		t.Fatal(err)
	}

	got, err := store.LoadProjects()
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("projects after round trip = %#v, want %#v", got, want)
	}

	restarted, err := NewStore(dir).LoadProjects()
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(restarted, want) {
		t.Fatalf("projects after restart = %#v, want %#v", restarted, want)
	}
}

func TestMissingAndCorruptProjectsReturnSafeEmptyListsAndErrors(t *testing.T) {
	store := NewStore(t.TempDir())
	missing, err := store.LoadProjects()
	if err != nil || missing == nil || len(missing) != 0 {
		t.Fatalf("missing projects = %#v, err=%v", missing, err)
	}

	if err := os.WriteFile(filepath.Join(store.dir, "projects.json"), []byte("{"), 0o644); err != nil {
		t.Fatal(err)
	}
	corrupt, err := store.LoadProjects()
	if err == nil || corrupt == nil || len(corrupt) != 0 {
		t.Fatalf("corrupt projects = %#v, err=%v", corrupt, err)
	}
}

func TestProjectMutationsAreIdempotentAndNormalizeDirectories(t *testing.T) {
	root := t.TempDir()
	first := filepath.Join(root, "first")
	second := filepath.Join(root, "second")
	for _, dir := range []string{first, second} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	store := NewStore(root)

	if err := store.AddProject(first); err != nil {
		t.Fatal(err)
	}
	if err := store.AddProject(first + string(os.PathSeparator) + "."); err != nil {
		t.Fatalf("duplicate AddProject should be idempotent: %v", err)
	}
	got, err := store.LoadProjects()
	if err != nil || !reflect.DeepEqual(got, []string{first}) {
		t.Fatalf("projects after duplicate add = %#v, err=%v", got, err)
	}

	if err := store.AddProject(second); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteProject(first + string(os.PathSeparator) + "."); err != nil {
		t.Fatal(err)
	}
	got, err = store.LoadProjects()
	if err != nil || !reflect.DeepEqual(got, []string{second}) {
		t.Fatalf("projects after deleting first = %#v, err=%v", got, err)
	}
	if err := store.DeleteProject(filepath.Join(root, "missing")); err != nil {
		t.Fatalf("deleting a missing project should be idempotent: %v", err)
	}
	got, err = store.LoadProjects()
	if err != nil || !reflect.DeepEqual(got, []string{second}) {
		t.Fatalf("projects after deleting missing = %#v, err=%v", got, err)
	}
}

func TestProjectFavoritesPersistWithNewestFirstOrdering(t *testing.T) {
	root := t.TempDir()
	first := filepath.Join(root, "first")
	second := filepath.Join(root, "second")
	store := NewStore(root)
	if err := store.SaveProjects([]string{first, second}); err != nil {
		t.Fatal(err)
	}

	if err := store.SetProjectFavorite(first, true); err != nil {
		t.Fatal(err)
	}
	if err := store.SetProjectFavorite(second, true); err != nil {
		t.Fatal(err)
	}
	if err := store.SetProjectFavorite(first, true); err != nil {
		t.Fatal(err)
	}

	got, err := store.LoadProjectFavorites()
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, []string{first, second}) {
		t.Fatalf("favorites after adding = %#v, want newest first", got)
	}

	if err := store.SetProjectFavorite(first, false); err != nil {
		t.Fatal(err)
	}
	restarted, err := NewStore(root).LoadProjectFavorites()
	if err != nil || !reflect.DeepEqual(restarted, []string{second}) {
		t.Fatalf("favorites after restart = %#v, err=%v", restarted, err)
	}
}

func TestProjectPathsSkipEmptyEntriesAndDeduplicateCaseInsensitive(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("project paths use Windows case-insensitive semantics")
	}
	root := t.TempDir()
	project := filepath.Join(root, "Project")
	doc := map[string][]string{
		"dirs":      {"", project, strings.ToUpper(project)},
		"favorites": {" ", strings.ToUpper(project), project},
	}
	b, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "projects.json"), b, 0o644); err != nil {
		t.Fatal(err)
	}

	store := NewStore(root)
	projects, err := store.LoadProjects()
	if err != nil || len(projects) != 1 || !strings.EqualFold(projects[0], project) {
		t.Fatalf("projects with empty/case-variant entries = %#v, err=%v", projects, err)
	}
	favorites, err := store.LoadProjectFavorites()
	if err != nil || len(favorites) != 1 || !strings.EqualFold(favorites[0], project) {
		t.Fatalf("favorites with empty/case-variant entries = %#v, err=%v", favorites, err)
	}
}

func TestProjectDeleteUsesCaseInsensitiveIdentityAndRemovesFavorite(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("project paths use Windows case-insensitive semantics")
	}
	root := t.TempDir()
	project := filepath.Join(root, "Project")
	store := NewStore(root)
	if err := store.SaveProjects([]string{project}); err != nil {
		t.Fatal(err)
	}
	if err := store.SetProjectFavorite(project, true); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteProject(strings.ToUpper(project)); err != nil {
		t.Fatal(err)
	}
	projects, err := store.LoadProjects()
	if err != nil || len(projects) != 0 {
		t.Fatalf("projects after case-variant delete = %#v, err=%v", projects, err)
	}
	favorites, err := store.LoadProjectFavorites()
	if err != nil || len(favorites) != 0 {
		t.Fatalf("favorites after case-variant delete = %#v, err=%v", favorites, err)
	}
}

func TestProjectMutationsAcrossStoresUseFileLock(t *testing.T) {
	root := t.TempDir()
	release, err := lockDocumentFile(filepath.Join(root, ".projects.lock"))
	if err != nil {
		t.Fatal(err)
	}

	completed := make(chan error, 1)
	go func() {
		completed <- NewStore(root).AddProject(filepath.Join(root, "project"))
	}()
	select {
	case err := <-completed:
		t.Fatalf("project mutation bypassed the cross-store lock: %v", err)
	case <-time.After(100 * time.Millisecond):
	}

	if err := release(); err != nil {
		t.Fatal(err)
	}
	if err := <-completed; err != nil {
		t.Fatal(err)
	}
}

func TestProjectMutationCreatesMissingStoreDirectory(t *testing.T) {
	root := filepath.Join(t.TempDir(), "missing", "nested")
	s := NewStore(root)
	project := filepath.Join(root, "fixture")
	if err := s.AddProject(project); err != nil {
		t.Fatal("initial project mutation failed:", err)
	}
	got, err := NewStore(root).LoadProjects()
	if err != nil || !reflect.DeepEqual(got, []string{project}) {
		t.Fatal(got, err)
	}
}
