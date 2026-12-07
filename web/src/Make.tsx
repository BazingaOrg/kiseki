import {useEffect, useMemo, useRef, useState} from 'react';
import type {ReactNode} from 'react';
import {Clapperboard, ImageDown} from 'lucide-react';

import {DEFAULT_OUTRO_TEXT} from '../../cli/branding.mjs';
import type {Capability, Capabilities, Remedy} from './capabilities';
import {equivalentCommand} from './command';
import {JobPanel} from './JobPanel';
import {basename, thumbUrl} from './media';
import {LYRICS_MODE_EVENT, lyricsModeStorageKey, type ProjectResponse} from './types';
import {Blocked, CommandHint, Section} from './ui';
import {FieldHelp} from './FieldHelp';
import {SignaturePreview} from './SignaturePreview';
import type {JobOptions} from './useJob';
import {hasPhotoCaptionFailure, type useJob} from './useJob';
import {useTabs} from './useTabs';
import {FilmField} from './FilmField';
import type {FilmSettings} from './types';

type Kind = 'render' | 'still';

const KIND_VERB: Record<Kind, string> = {render: '渲染', still: '导出'};
const DEFAULT_SIGNATURE_NAME = 'Bazinga';

const constrainOptions = (kind: Kind, options: JobOptions): JobOptions => ({
  ...options,
  format: options.format === 'portrait' ? 'portrait' : 'landscape',
  signatureName: typeof options.signatureName === 'string' ? options.signatureName : '',
  ...(kind === 'render' ? {
    draft: false,
    trim: 'full' as const,
    speed: 'balanced' as const,
    template: null,
    outroText: typeof options.outroText === 'string' ? options.outroText : DEFAULT_OUTRO_TEXT,
    photo: undefined,
  } : {
    photo: typeof options.photo === 'string' && options.photo.trim() ? options.photo : null,
  }),
});

const FORMAT_LABELS: {value: 'landscape' | 'portrait'; label: string}[] = [
  {value: 'landscape', label: '横版'},
  {value: 'portrait', label: '竖版'},
];

const RENDER_DEFAULTS: JobOptions = {
  lyricsMode: 'bilingual',
  exif: false,
  sign: false,
  photoCaption: false,
  photoCaptionMode: 'existing',
  dark: false,
  format: 'landscape',
  draft: false,
  trim: 'full',
  speed: 'balanced',
  template: null,
  outroText: DEFAULT_OUTRO_TEXT,
  signatureName: DEFAULT_SIGNATURE_NAME,
};

const STILL_DEFAULTS: JobOptions = {
  exif: false,
  sign: false,
  photoCaption: false,
  photoCaptionMode: 'existing',
  dark: false,
  format: 'landscape',
  scale: 2,
  signatureName: DEFAULT_SIGNATURE_NAME,
  photo: null,
};

interface OptionsFormProps {
  kind: Kind;
  photos: string[];
  options: JobOptions;
  onChange: (options: JobOptions) => void;
  captionCount: number;
  onManageCaptions: () => void;
  hasTranslation: boolean;
  filmField: ReactNode;
}

const OptionsForm = ({kind, photos, options, onChange, captionCount, onManageCaptions, hasTranslation, filmField}: OptionsFormProps) => {
  const set = <K extends keyof JobOptions>(key: K, value: JobOptions[K]) =>
    onChange({...options, [key]: value});

  const format = options.format === 'portrait' ? 'portrait' : 'landscape';
  const selectedPhoto = kind === 'still' && options.photo && photos.includes(options.photo) ? options.photo : null;
  const stillSingle = kind === 'still' && (photos.length <= 1 || selectedPhoto !== null);
  const activeStillPhoto = selectedPhoto ?? photos[0] ?? null;

  return (
    <div className="make-form">
      {kind === 'still' && photos.length > 0 && (
        <div className="make-field still-target-field">
          <span className="make-field-label">导出范围</span>
          {photos.length > 1 ? (
            <div className="make-radio-group" role="group" aria-label="导出范围">
              <label className="make-radio">
                <input
                  type="radio"
                  name="still-scope"
                  checked={stillSingle}
                  onChange={() => set('photo', activeStillPhoto)}
                />
                单张
              </label>
              <label className="make-radio">
                <input
                  type="radio"
                  name="still-scope"
                  checked={!stillSingle}
                  onChange={() => set('photo', null)}
                />
                全部（{photos.length} 张）
              </label>
            </div>
          ) : (
            <p className="make-field-hint">当前目录共 1 张照片：{basename(photos[0])}</p>
          )}
          {stillSingle && photos.length > 1 && activeStillPhoto && (
            <div className="still-photo-picker">
              <div className="still-photo-picker-meta">
                <span>当前选中：{basename(activeStillPhoto)}</span>
                <span>{photos.indexOf(activeStillPhoto) + 1} / {photos.length}</span>
              </div>
              <ol className="still-photo-strip" aria-label="选择要导出的照片">
                {photos.map((photoPath, idx) => {
                  const active = photoPath === activeStillPhoto;
                  const name = basename(photoPath);
                  return (
                    <li key={photoPath}>
                      <button
                        type="button"
                        className={active ? 'still-photo-option still-photo-option-active' : 'still-photo-option'}
                        aria-pressed={active}
                        title={name}
                        onClick={() => set('photo', photoPath)}
                      >
                        <img src={thumbUrl(photoPath, 400)} alt="" loading={idx < 16 ? 'eager' : 'lazy'} decoding="async" />
                        <span>{name}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            </div>
          )}
        </div>
      )}
      {filmField}
      {kind === 'render' && (
        <div className="make-field">
          <span className="make-field-label">歌词显示</span>
          <div className="make-radio-group" role="group" aria-label="歌词显示">
            <label className="make-radio">
              <input type="radio" name="lyrics-mode" checked={options.lyricsMode === 'original' || (options.lyricsMode !== 'none' && !hasTranslation)} onChange={() => set('lyricsMode', 'original')} />
              原文
            </label>
            <label className="make-radio">
              <input type="radio" name="lyrics-mode" disabled={!hasTranslation} checked={hasTranslation && options.lyricsMode !== 'original' && options.lyricsMode !== 'none'} onChange={() => set('lyricsMode', 'bilingual')} />
              {hasTranslation ? '双语' : '双语（无译文）'}
            </label>
            <label className="make-radio">
              <input type="radio" name="lyrics-mode" checked={options.lyricsMode === 'none'} onChange={() => set('lyricsMode', 'none')} />
              不显示
            </label>
          </div>
        </div>
      )}
      <div className="make-field">
        <label className="make-field-label" htmlFor={`${kind}-signature`}>签名</label>
        <input
          id={`${kind}-signature`}
          className="make-text-input"
          value={options.signatureName ?? ''}
          placeholder="输入你的名字（汉字用毛笔字）"
          onChange={(event) => {
            const signatureName = event.target.value;
            if (kind === 'still' && signatureName.trim() && !options.sign) onChange({...options, signatureName, sign: true});
            else set('signatureName', signatureName);
          }}
        />
        <p className="make-field-hint">
          {kind === 'render'
            ? '默认签 Bazinga，可改成你的名字（汉字用毛笔字）；勾选「签名落款」也会印在照片上。'
            : '默认签 Bazinga，可改成你的名字（汉字用毛笔字）；勾选下方「签名落款」后生效。'}
        </p>
        <SignaturePreview name={options.signatureName ?? ''} />
      </div>
      {kind === 'render' && (
        <div className="make-field">
          <label className="make-field-label" htmlFor={`${kind}-outro`}>片尾文字</label>
          <input
            id={`${kind}-outro`}
            className="make-text-input"
            value={options.outroText ?? DEFAULT_OUTRO_TEXT}
            maxLength={80}
            onChange={(event) => set('outroText', event.target.value)}
          />
          <p className="make-field-hint">显示在片尾白场，留空则不显示。</p>
        </div>
      )}
      <div className="make-checkboxes">
        <label className="make-checkbox">
          <input type="checkbox" checked={options.exif} onChange={(e) => set('exif', e.target.checked)} />
          EXIF 展签
        </label>
        <label className="make-checkbox">
          <input
            type="checkbox"
            checked={options.sign}
            onChange={(e) => set('sign', e.target.checked)}
          />
          签名落款
        </label>
        <label className="make-checkbox">
          <input type="checkbox" checked={options.dark} onChange={(e) => set('dark', e.target.checked)} />
          暗色底
        </label>
      </div>
      <div className="make-field make-caption-field">
        <div className="make-checkbox-with-help">
          <label className="make-checkbox">
            <input
              type="checkbox"
              checked={options.photoCaption === true && captionCount > 0}
              disabled={captionCount === 0}
              onChange={(e) => set('photoCaption', e.target.checked)}
            />
            显示已有图片旁白
          </label>
          <FieldHelp label="了解图片旁白">只在作品中显示已生成的文字，不会在制作时调用 AI。可以先到素材页生成或修改。</FieldHelp>
        </div>
        <p className="make-field-hint">已有 {captionCount}/{photos.length} 张旁白{captionCount < photos.length ? '，其余保持原样' : ''} · <button type="button" className="link-button" onClick={onManageCaptions}>去素材页管理</button></p>
      </div>

      <div className="make-field">
        <span className="make-field-label">画幅</span>
        <div className="make-radio-group">
          {FORMAT_LABELS.map((item) => (
            <label className="make-radio" key={item.value}>
              <input
                type="radio"
                name={`${kind}-format`}
                checked={format === item.value}
                onChange={() => set('format', item.value)}
              />
              {item.label}
            </label>
          ))}
        </div>
      </div>
    </div>
  );
};

interface ActionCardProps {
  kind: Kind;
  capability: Capability;
  folder: string;
  photos: string[];
  hasAudio: boolean;
  onRemedy: (target: Remedy['target']) => void;
  onManageCaptions: () => void;
  job: ReturnType<typeof useJob>;
  isActive: boolean;
  otherRunning: boolean;
  onStart: (options: JobOptions) => void;
  onReset: () => void;
  onViewResults: () => void;
  captionCount: number;
  hasTranslation?: boolean;
  outroText: string;
  filmField: ReactNode;
}

const ActionCard = ({
  kind,
  capability,
  folder,
  photos,
  hasAudio,
  onRemedy,
  onManageCaptions,
  job,
  isActive,
  otherRunning,
  onStart,
  onReset,
  onViewResults,
  captionCount,
  hasTranslation = false,
  outroText,
  filmField,
}: ActionCardProps) => {
  const [options, setOptions] = useState<JobOptions>(() =>
    kind === 'render'
      ? {...RENDER_DEFAULTS, outroText}
      : {...STILL_DEFAULTS, photo: photos[0] ?? null},
  );
  const [submittedOptions, setSubmittedOptions] = useState<JobOptions | null>(null);
  const lyricsModeKey = lyricsModeStorageKey(folder);
  const outroFolderRef = useRef(folder);
  const prevKindRef = useRef(kind);

  useEffect(() => {
    const kindChanged = prevKindRef.current !== kind;
    prevKindRef.current = kind;
    setOptions((previous) => constrainOptions(kind, {
      ...previous,
      ...(kind === 'render'
        ? {lyricsMode: previous.lyricsMode === 'original' || previous.lyricsMode === 'none' ? previous.lyricsMode : 'bilingual'}
        : {
          scale: previous.scale ?? 2,
          photo: kindChanged ? (photos[0] ?? null) : (previous.photo && photos.includes(previous.photo) ? previous.photo : previous.photo === null ? null : (photos[0] ?? null)),
        }),
    }));
  }, [kind, photos]);

  useEffect(() => {
    const folderChanged = outroFolderRef.current !== folder;
    outroFolderRef.current = folder;
    setOptions((previous) => ({
      ...previous,
      outroText,
      ...(folderChanged ? {signatureName: DEFAULT_SIGNATURE_NAME, photo: kind === 'still' ? (photos[0] ?? null) : undefined} : {}),
    }));
  }, [folder, outroText, kind, photos]);

  useEffect(() => {
    if (kind !== 'render') return;
    let lyricsMode: 'original' | 'bilingual' | 'none' = 'bilingual';
    try {
      const saved = localStorage.getItem(lyricsModeKey);
      if (saved === 'original' || saved === 'none') lyricsMode = saved;
    } catch {}
    setOptions((previous) => ({...previous, lyricsMode}));
  }, [kind, lyricsModeKey]);

  useEffect(() => {
    if (captionCount === 0) setOptions((previous) => previous.photoCaption ? {...previous, photoCaption: false} : previous);
  }, [captionCount]);

  const handleOptionsChange = (next: JobOptions) => {
    if (kind === 'render' && next.lyricsMode !== options.lyricsMode) {
      try {
        localStorage.setItem(lyricsModeKey, next.lyricsMode === 'original' || next.lyricsMode === 'none' ? next.lyricsMode : 'bilingual');
        window.dispatchEvent(new Event(LYRICS_MODE_EVENT));
      } catch {}
    }
    setOptions(constrainOptions(kind, next));
  };

  useEffect(() => {
    if (!isActive || !job.snapshotOptions || submittedOptions) return;
    setSubmittedOptions(job.snapshotOptions);
    setOptions((prev) => constrainOptions(kind, {...prev, ...job.snapshotOptions}));
  }, [isActive, job.snapshotOptions, kind, submittedOptions]);

  const effectiveOptions = useMemo<JobOptions>(() => {
    if (kind !== 'still') return options;
    const validPhoto = options.photo && photos.includes(options.photo) ? options.photo : (photos.length === 1 ? photos[0] : null);
    return {
      ...options,
      photo: validPhoto,
      signatureName: options.sign ? options.signatureName : '',
    };
  }, [kind, options, photos]);

  const showJobPanel = isActive && job.status !== 'idle';
  const adjustLabel = kind === 'render' ? '调整参数再渲染' : '调整参数再导出';
  const handleAdjust = () => {
    onReset();
  };
  const command = useMemo(
    () => equivalentCommand(kind, folder, effectiveOptions),
    [kind, folder, effectiveOptions],
  );
  const submitLabel = kind === 'render'
    ? '开始渲染'
    : effectiveOptions.photo || photos.length <= 1
      ? '导出这张'
      : `导出全部 ${photos.length} 张`;
  const readySummary = kind === 'render'
    ? `${photos.length} 张照片 · ${hasAudio ? '配乐视频' : '无声视频'}`
    : `共 ${photos.length} 张照片`;

  return (
      <div className={capability.enabled ? 'action-card' : 'action-card action-card-blocked'}>
      {capability.enabled ? (
        showJobPanel ? (
          <div className="action-card-content">
            <JobPanel
              verb={KIND_VERB[kind]}
              status={job.status}
              events={job.events}
              error={job.error}
              onCancel={job.cancel}
              onReset={handleAdjust}
              resetLabel={adjustLabel}
              doneAction={{label: '查看成果', onClick: onViewResults}}
              failActions={hasPhotoCaptionFailure(job.status, job.failureStage, job.events) && submittedOptions ? [
                {label: '重试图片旁白', primary: true, onClick: () => onStart(submittedOptions)},
                {label: '不加旁白，继续制作', onClick: () => onStart({...submittedOptions, photoCaption: false})},
              ] : undefined}
            />
          </div>
        ) : (
          <>
            <div className="action-card-content">
              <div className="action-ready-row">
                <p className="action-ready">素材齐了，可以开工 ：）</p>
                <span className="action-ready-meta">{readySummary}</span>
              </div>
              <OptionsForm kind={kind} photos={photos} options={options} onChange={handleOptionsChange} captionCount={captionCount} onManageCaptions={onManageCaptions} hasTranslation={hasTranslation} filmField={filmField} />
              {otherRunning && <p className="hint">另一项任务正在跑，等它结束再开始。</p>}
            </div>
            <div className="action-card-footer">
              <button className="primary-button" disabled={otherRunning} onClick={() => { setSubmittedOptions(effectiveOptions); onStart(effectiveOptions); }}>
                {submitLabel}
              </button>
              <CommandHint command={command} label="复制命令" />
            </div>
          </>
        )
      ) : (
        <div className="action-card-content">
          <Blocked capability={capability} onRemedy={onRemedy} currentSection="make" />
        </div>
      )}
    </div>
  );
};

interface MakeProps {
  filmSettings: FilmSettings;
  onFilmChange: (settings: FilmSettings) => void;
  project: ProjectResponse;
  capabilities: Capabilities;
  onRemedy: (target: Remedy['target']) => void;
  onManageCaptions: () => void;
  /** 由 Workbench 持有，以便切换区段时保留任务与取消入口。 */
  job: ReturnType<typeof useJob>;
  activeKind: Kind | null;
  locked: boolean;
  onStart: (kind: Kind, options: JobOptions) => void;
  onReset: () => void;
  onViewResults: () => void;
}

const OUTPUT_KINDS: readonly Kind[] = ['render', 'still'];

export const Make = ({filmSettings, onFilmChange, project, capabilities, onRemedy, onManageCaptions, job, activeKind, locked, onStart, onReset, onViewResults}: MakeProps) => {
  const captionCount = project.assets?.photos.items.filter((item) => Boolean(item.caption)).length ?? 0;
  const otherRunning = () => locked;
  const [selectedKind, setSelectedKind] = useState<Kind>(() => activeKind ?? 'render');

  useEffect(() => {
    if (activeKind) setSelectedKind(activeKind);
  }, [activeKind]);

  const tabs = useTabs({values: OUTPUT_KINDS, value: selectedKind, onValueChange: setSelectedKind, idPrefix: 'make-output'});
  const outputTabs: {kind: Kind; label: string; description: string; icon: ReactNode; capability: Capability}[] = [
    {kind: 'render', label: '渲染相册视频', description: '排成影像日记，无歌也能做无声视频', icon: <Clapperboard size={17} strokeWidth={1.5} />, capability: capabilities.renderVideo},
    {kind: 'still', label: '导出静态图', description: '单张或批量导出成片同款静态图', icon: <ImageDown size={17} strokeWidth={1.5} />, capability: capabilities.exportStill},
  ];
  const selectedTab = outputTabs.find((tab) => tab.kind === selectedKind) ?? outputTabs[0];
  const filmField = <FilmField folder={project.path} photos={project.assets?.photos.items ?? []} settings={filmSettings} onSettingsChange={onFilmChange} locked={locked} />;

  return (
    <Section title="制作" titleHidden>
      <div className="make-output">
        <div className="make-output-tabs" {...tabs.tabListProps} role="tablist" aria-label="输出方式">
          {outputTabs.map((tab) => {
            const tabProps = tabs.getTabProps(tab.kind);
            return (
              <button
                key={tab.kind}
                type="button"
                {...tabProps}
                aria-controls="make-output-panel"
                className={selectedKind === tab.kind ? 'make-output-tab make-output-tab-active' : 'make-output-tab'}
              >
                <span className="make-output-tab-title"><span className="make-output-tab-icon">{tab.icon}</span>{tab.label}</span>
                <small>{tab.description}</small>
              </button>
            );
          })}
        </div>
        <div id="make-output-panel" role="tabpanel" aria-labelledby={`make-output-tab-${selectedTab.kind}`}>
            <ActionCard
              kind={selectedKind}
              capability={selectedKind === 'render' ? capabilities.renderVideo : capabilities.exportStill}
          folder={project.path}
          photos={project.photos}
          hasAudio={project.audio !== null}
          onRemedy={onRemedy}
          onManageCaptions={onManageCaptions}
          job={job}
          isActive={activeKind === selectedKind}
          otherRunning={otherRunning()}
          onStart={(options) => onStart(selectedKind, options)}
          onReset={onReset}
          onViewResults={onViewResults}
          captionCount={captionCount}
          hasTranslation={selectedKind === 'render' && Boolean(project.lyrics?.some((line) => line.translation?.text))}
          outroText={project.outroText ?? DEFAULT_OUTRO_TEXT}
          filmField={filmField}
        />
        </div>
      </div>
    </Section>
  );
};
