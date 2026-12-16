import {leafOf} from '../utils.js';
import {dirIdentity} from './view.js';

export function createSessionProjects({
  state, backend, addProjectButton, setStatus, getGeneration,
  hasLoadedSessions, renderHistory, renderNavigation, syncArchiveView, hasOpenSessionInDirectory,
}) {
  let addProjectBound = false;

  function importedDirectories() {
    return new Set(state.projects.map(dirIdentity).filter(Boolean));
  }

  async function loadProjects(isCurrent = () => true) {
    if (typeof backend?.ListProjects !== 'function') {
      state.projects = [];
      if (hasLoadedSessions()) renderHistory();
      else renderNavigation();
      syncArchiveView();
      return true;
    }
    try {
      const projects = await backend.ListProjects();
      if (!isCurrent()) return false;
      state.projects = Array.isArray(projects) ? projects : [];
      if (hasLoadedSessions()) renderHistory();
      else renderNavigation();
      syncArchiveView();
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      state.projects = [];
      if (hasLoadedSessions()) renderHistory();
      else renderNavigation();
      syncArchiveView();
      setStatus('加载项目失败: ' + error, 'warn');
      return false;
    }
  }

  async function loadProjectFavorites() {
    if (typeof backend?.ListProjectFavorites !== 'function') {
      state.projectFavorites = [];
      if (hasLoadedSessions()) renderHistory();
      return true;
    }
    try {
      const favorites = await backend.ListProjectFavorites();
      state.projectFavorites = Array.isArray(favorites) ? favorites : [];
      if (hasLoadedSessions()) renderHistory();
      return true;
    } catch (error) {
      state.projectFavorites = [];
      if (hasLoadedSessions()) renderHistory();
      setStatus('加载项目收藏失败: ' + error, 'warn');
      return false;
    }
  }

  async function addProjectFromChooser() {
    if (typeof backend?.ChooseProjectDir !== 'function') return;
    const lifecycle = getGeneration();
    let dir;
    try {
      dir = await backend.ChooseProjectDir();
      if (lifecycle !== getGeneration()) return;
    } catch (error) {
      if (lifecycle !== getGeneration()) return;
      setStatus('选择项目目录失败: ' + error, 'warn');
      return;
    }
    if (dir === '' || dir === undefined || dir === null) return;
    if (typeof backend?.AddProject !== 'function') return;
    try {
      await backend.AddProject(dir);
      if (lifecycle !== getGeneration()) return;
      if (await loadProjects(() => lifecycle === getGeneration())) {
        state.collapseAllDone = true;
        state.collapsedDirs.delete(dirIdentity(dir));
        renderNavigation();
        setStatus('已导入文件夹: ' + leafOf(dir), 'ok');
      }
    } catch (error) {
      if (lifecycle !== getGeneration()) return;
      setStatus('添加项目失败: ' + error, 'warn');
    }
  }

  function bindProjectButton() {
    if (addProjectBound || !addProjectButton || typeof addProjectButton.addEventListener !== 'function') return;
    addProjectBound = true;
    addProjectButton.addEventListener('click', addProjectFromChooser);
  }

  async function removeProject(target) {
    const identity = dirIdentity(target.dir);
    if (!importedDirectories().has(identity)) return false;
    if (typeof backend.DeleteProject !== 'function') {
      setStatus('移除项目功能不可用', 'warn');
      return false;
    }
    const lifecycle = getGeneration();
    try {
      await backend.DeleteProject(target.dir);
      if (lifecycle !== getGeneration()) return false;
      state.projects = state.projects.filter(dir => dirIdentity(dir) !== identity);
      state.projectFavorites = state.projectFavorites.filter(dir => dirIdentity(dir) !== identity);
      renderHistory();
      syncArchiveView();
      const hasOpenSession = hasOpenSessionInDirectory(identity);
      setStatus('已移除项目: ' + leafOf(target.dir)
        + (hasOpenSession ? '（文件和已打开会话保留）' : '（文件保留）'), 'ok');
      return true;
    } catch (error) {
      if (lifecycle === getGeneration()) setStatus('移除项目失败: ' + error, 'warn');
      return false;
    }
  }

  async function toggleProjectFavorite(target) {
    if (typeof backend?.SetProjectFavorite !== 'function') {
      setStatus('项目收藏功能不可用', 'warn');
      return false;
    }
    const favorite = !target.favorite;
    try {
      await backend.SetProjectFavorite(target.dir, favorite);
    } catch (error) {
      setStatus((favorite ? '添加收藏失败: ' : '取消收藏失败: ') + error, 'warn');
      return false;
    }
    const identity = dirIdentity(target.dir);
    const current = Array.isArray(state.projectFavorites) ? state.projectFavorites : [];
    state.projectFavorites = current.filter((dir) => dirIdentity(dir) !== identity);
    if (favorite) state.projectFavorites.unshift(target.dir);
    renderHistory();
    setStatus(favorite ? '已收藏项目: ' + leafOf(target.dir) : '已取消收藏: ' + leafOf(target.dir), 'ok');
    return true;
  }

  async function openFolder(target) {
    if (typeof backend?.OpenFolder !== 'function') {
      setStatus('打开文件夹功能不可用', 'warn');
      return false;
    }
    try {
      await backend.OpenFolder(target.dir);
      return true;
    } catch (error) {
      setStatus('打开文件夹失败: ' + error, 'warn');
      return false;
    }
  }

  return {importedDirectories, loadProjects, loadProjectFavorites, bindProjectButton,
    addProjectFromChooser, removeProject, toggleProjectFavorite, openFolder};
}
