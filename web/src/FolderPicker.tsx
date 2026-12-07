import {useEffect, useRef, useState, type KeyboardEvent} from 'react';
import {ChevronRight, Clock3, Folder, X} from 'lucide-react';

import {createLatestGate} from './latest';
import {forgetFolder, loadRecentFolders, rememberFolder, type RecentFolder} from './recentFolders';
import type {DirsResponse, ProjectResponse, RuntimeResponse} from './types';

const pathSeparator = (p: string): string => (p.includes('\\') && !p.includes('/') ? '\\' : '/');

// 面包屑只在沙箱根目录(root)及其下渲染——根之上的路径段点了必然 403,
// 不该展示成可点的按钮。
const splitBreadcrumb = (fullPath: string, root: string): {label: string; path: string}[] => {
  const sep = pathSeparator(fullPath);
  const parts = fullPath.split(sep).filter((part) => part.length > 0);
  const crumbs: {label: string; path: string}[] = [];
  let acc = fullPath.startsWith(sep) ? sep : '';
  parts.forEach((part, index) => {
    acc = index === 0 && !fullPath.startsWith(sep) ? part : acc + (acc.endsWith(sep) ? '' : sep) + part;
    crumbs.push({label: part, path: acc});
  });
  if (crumbs.length === 0) {
    crumbs.push({label: fullPath, path: fullPath});
  }
  const withinRoot = crumbs.filter((crumb) => crumb.path === root || crumb.path.startsWith(root + sep));
  return withinRoot.length > 0 ? withinRoot : crumbs.slice(-1);
};

interface FolderPickerProps {
  runtime: RuntimeResponse;
  onProjectSelected: (path: string) => Promise<ProjectResponse | null | undefined>;
  onInteractionStart: () => void;
}

export const FolderPicker = ({runtime, onProjectSelected, onInteractionStart}: FolderPickerProps) => {
  const [columns, setColumns] = useState<DirsResponse[]>([]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [recentFolders, setRecentFolders] = useState<RecentFolder[]>(loadRecentFolders);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failedDir, setFailedDir] = useState<{path: string; parentColumn: number} | null>(null);
  const [selecting, setSelecting] = useState(false);
  const pendingFocusColumn = useRef<number | null>(null);
  const columnsRef = useRef<HTMLDivElement>(null);
  // loadDirs 和 handleSelectFolder 共用同一个 gate ——
  // 两者操作重叠的界面状态(面包屑、列表、error),各用一个等于没修。
  const gate = useRef(createLatestGate()).current;

  const loadDirs = (targetPath: string, parentColumn = -1) => {
    onInteractionStart();
    const ticket = gate.begin();
    const previousSelectedPath = selectedPath;
    if (parentColumn >= 0) setSelectedPath(targetPath);
    setLoading(true);
    setError(null);
    setFailedDir(null);
    fetch(`/api/dirs?path=${encodeURIComponent(targetPath)}`)
      .then((res) => {
        if (!res.ok) throw new Error('failed');
        return res.json();
      })
      .then((data: DirsResponse) => {
        if (!gate.isCurrent(ticket)) return;
        setColumns((current) => parentColumn < 0 ? [data] : [...current.slice(0, parentColumn + 1), data]);
        setSelectedPath(data.path);
      })
      .catch(() => {
        if (!gate.isCurrent(ticket)) return;
        pendingFocusColumn.current = null;
        setSelectedPath(previousSelectedPath);
        setFailedDir({path: targetPath, parentColumn});
        setError('浏览这个文件夹时出了点问题。');
      })
      .finally(() => {
        if (gate.isCurrent(ticket)) setLoading(false);
      });
  };

  useEffect(() => {
    if (runtime.projectSelection === 'sandbox' && runtime.root) loadDirs(runtime.root);
  }, [runtime.projectSelection, runtime.root]);

  useEffect(() => {
    const columnIndex = pendingFocusColumn.current;
    if (columnIndex === null || columns.length <= columnIndex) return;
    pendingFocusColumn.current = null;
    document.querySelectorAll<HTMLElement>('.folder-column')[columnIndex]?.querySelector<HTMLElement>('.folder-item')?.focus();
  }, [columns]);

  useEffect(() => {
    const scroller = columnsRef.current;
    if (!scroller) return;
    scroller.scrollTo({
      left: scroller.scrollWidth,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
  }, [columns]);

  const handleSelectFolder = async (targetPath = selectedPath) => {
    if (!targetPath) return;
    onInteractionStart();
    const ticket = gate.begin();
    setSelecting(true);
    setError(null);
    try {
      const data = await onProjectSelected(targetPath);
      if (!gate.isCurrent(ticket) || data === undefined) return;
      if (data !== null) {
        setRecentFolders(rememberFolder({name: data.name, path: data.path}));
      }
    } catch {
      if (gate.isCurrent(ticket)) setError('读取这个文件夹时出了点问题。');
    } finally {
      if (gate.isCurrent(ticket)) setSelecting(false);
    }
  };

  const handleNativeOpen = async () => {
    onInteractionStart();
    setSelecting(true); setError(null);
    try {
      const selected = await window.kisekiDesktop?.openProject();
      if (!selected) { setSelecting(false); return; }
      await handleSelectFolder(selected.path);
    } catch { setError('无法打开这个项目。'); setSelecting(false); }
  };

  const root = columns[0]?.root;
  const visibleRecentFolders = root
    ? recentFolders.filter((folder) => folder.path === root || folder.path.startsWith(root + pathSeparator(root)))
    : [];
  const duplicateRecentNames = new Set(
    visibleRecentFolders
      .map((folder) => folder.name)
      .filter((name, index, list) => list.indexOf(name) !== index),
  );
  const recentLabel = (folder: RecentFolder) => {
    if (!duplicateRecentNames.has(folder.name)) return folder.name;
    const parts = folder.path.split(pathSeparator(folder.path)).filter(Boolean);
    const parent = parts.length >= 2 ? parts[parts.length - 2] : '';
    return parent ? `${parent}/${folder.name}` : folder.name;
  };
  const hasProjectMarker = columns.some((column) => column.dirs.some((dir) => dir.isProject));
  const crumbs = selectedPath && root ? splitBreadcrumb(selectedPath, root) : [];
  const selectedName = crumbs[crumbs.length - 1]?.label ?? '';

  const handleFolderKeyDown = (event: KeyboardEvent<HTMLButtonElement>, columnIndex: number, dirPath: string) => {
    const items = Array.from(event.currentTarget.closest('.folder-column')?.querySelectorAll<HTMLButtonElement>('.folder-item') ?? []);
    const itemIndex = items.indexOf(event.currentTarget);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const offset = event.key === 'ArrowDown' ? 1 : -1;
      items[(itemIndex + offset + items.length) % items.length]?.focus();
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      pendingFocusColumn.current = columnIndex + 1;
      loadDirs(dirPath, columnIndex);
    } else if (event.key === 'ArrowLeft' && columnIndex > 0) {
      event.preventDefault();
      document.querySelectorAll<HTMLElement>('.folder-column')[columnIndex - 1]?.querySelector<HTMLElement>('.folder-item[aria-selected="true"]')?.focus();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      handleSelectFolder(dirPath);
    }
  };

  return (
    <div className={runtime.projectSelection === 'sandbox' ? 'folder-picker folder-picker-browser' : 'folder-picker'} onDragOver={(event) => { if (window.kisekiDesktop) event.preventDefault(); }} onDrop={async (event) => {
      if (!window.kisekiDesktop) return;
      event.preventDefault();
      const file = event.dataTransfer.files[0];
      if (!file) return;
      onInteractionStart();
      setSelecting(true); setError(null);
      try { const selected = await window.kisekiDesktop.openDroppedProject(file); await handleSelectFolder(selected.path); }
      catch { setError('无法打开拖入的项目文件夹。'); setSelecting(false); }
    }}>
      {runtime.projectSelection === 'native' && window.kisekiDesktop && <button className="primary-button" disabled={selecting} onClick={handleNativeOpen}><Folder size={16} />打开项目</button>}
      {error && (
        <p className="hint hint-error" role="alert">
          {error}
          {failedDir && (
            <button type="button" className="link-button inline-retry" onClick={() => loadDirs(failedDir.path, failedDir.parentColumn)}>
              重试
            </button>
          )}
        </p>
      )}

      {runtime.projectSelection === 'sandbox' && visibleRecentFolders.length > 0 && (
        <section className="recent-folders" aria-labelledby="recent-folders-title">
          <h2 id="recent-folders-title">最近使用</h2>
          <div className="recent-folder-list">
            {visibleRecentFolders.map((folder) => (
              <div className="recent-folder" key={folder.path}>
                <button type="button" className="recent-folder-open" onClick={() => handleSelectFolder(folder.path)} title={folder.path}>
                  <Clock3 size={14} strokeWidth={1.5} />
                  <span>{recentLabel(folder)}</span>
                </button>
                <button
                  type="button"
                  className="recent-folder-remove"
                  aria-label={`从最近使用中移除「${folder.name}」`}
                  title="只从最近使用中去掉，不删除文件夹"
                  onClick={() => {
                    onInteractionStart();
                    setRecentFolders(forgetFolder(folder.path));
                  }}
                >
                  <X size={13} strokeWidth={1.5} />
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {runtime.projectSelection === 'sandbox' && columns.length > 0 && (
        <nav className="breadcrumb" aria-label="当前位置">
          {crumbs.map((crumb, index) => (
            <span className="breadcrumb-crumb" key={crumb.path}>
              {index > 0 && <ChevronRight className="breadcrumb-sep" size={13} />}
              <button className="breadcrumb-item" onClick={() => loadDirs(crumb.path)}>{crumb.label}</button>
            </span>
          ))}
        </nav>
      )}

      {runtime.projectSelection === 'sandbox' && (
        <div className="folder-columns" ref={columnsRef} aria-busy={loading || columns.length === 0}>
          {columns.length === 0 && (
            <section className="folder-column" aria-label="正在读取文件夹">
              <p className="folder-empty">{error ? '' : '正在读取文件夹…'}</p>
            </section>
          )}
          {columns.map((column, columnIndex) => (
            <section className="folder-column" key={column.path} aria-label={`${splitBreadcrumb(column.path, column.root).slice(-1)[0]?.label ?? column.path}中的文件夹`}>
              <ul className="folder-list">
                {column.dirs.length === 0 && (
                  <li className="folder-empty">没有下一层文件夹</li>
                )}
                {column.dirs.map((dir) => {
                  const isSelected = selectedPath === dir.path || columns[columnIndex + 1]?.path === dir.path;
                  return (
                    <li key={dir.path}>
                      <button
                        className="folder-item"
                        aria-selected={isSelected}
                        onClick={() => loadDirs(dir.path, columnIndex)}
                        onDoubleClick={() => handleSelectFolder(dir.path)}
                        onKeyDown={(event) => handleFolderKeyDown(event, columnIndex, dir.path)}
                      >
                        <Folder size={15} strokeWidth={1.5} className="folder-item-icon" />
                        <span className="folder-item-name">{dir.name}</span>
                        {dir.isProject && <span className="folder-project-mark" title="检测到 kiseki 文件" aria-label="检测到 kiseki 文件">●</span>}
                        <ChevronRight size={13} className="folder-item-chevron" aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}

      {runtime.projectSelection === 'sandbox' && <div className="folder-actions">
        <span className="folder-selection" title={selectedPath ?? undefined}>
          {selectedPath ? `当前选择：${selectedName}` : '请选择一个文件夹'}
          {hasProjectMarker && <span className="folder-legend"> · ● 已有 kiseki 配置</span>}
        </span>
        <button className="primary-button" onClick={() => handleSelectFolder()} disabled={selecting || !selectedPath}>
          {selecting ? '正在读取…' : selectedName ? `打开「${selectedName}」` : '打开文件夹'}
        </button>
      </div>}
    </div>
  );
};
