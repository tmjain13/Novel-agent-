import React, { useState, useRef } from 'react';
import {
  Download,
  FileText,
  Database,
  BookOpen,
  Users,
  Calendar,
  X,
  FileCode,
  Table,
  Printer,
  FileType,
  Eye,
} from 'lucide-react';
import { Novel, Chapter, StoryBible, Character, TimelineEvent } from '../types';
import { StorageService } from '../db/storage';
import { buildDocxBlob, DocxSection } from '../utils/docxExport';
import { useDialogAccessibility } from '../hooks/useDialogAccessibility';

interface ExportModalProps {
  novel: Novel;
  onClose: () => void;
}

function triggerBlobDownload(blob: Blob, filename: string) {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof document === 'undefined') {
    throw new Error('Browser file downloads are unsupported in this environment.');
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function triggerDownload(content: string, filename: string, mime: string) {
  if (typeof Blob === 'undefined') {
    throw new Error('File export is unsupported in this browser.');
  }
  triggerBlobDownload(new Blob([content], { type: mime }), filename);
}

function safeSlug(title: string): string {
  return (title || 'project').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function csvCell(value: string | number | undefined): string {
  const str = String(value ?? '');
  return `"${str.replace(/"/g, '""')}"`;
}

export function formatManuscriptHtml(novel: Novel, chapters: Chapter[], guide?: StoryBible): string {
  const sorted = chapters.slice().sort((a, b) => a.chapterNumber - b.chapterNumber);
  const chaptersHtml = sorted
    .map((ch) => {
      const paragraphs = (ch.content || '[No content yet]')
        .split(/\n{2,}/)
        .map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br/>')}</p>`)
        .join('\n');
      return `<section class="chapter">
  <h2>Chapter ${ch.chapterNumber}: ${escapeHtml(ch.title)}</h2>
  ${paragraphs}
</section>`;
    })
    .join('\n<hr/>\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(novel.title)}</title>
  <style>
    body { font-family: Georgia, "Noto Serif Devanagari", "Noto Sans Devanagari", "Times New Roman", serif; max-width: 720px; margin: 3rem auto; padding: 0 1.5rem; color: #1c1917; line-height: 1.75; }
    header { text-align: center; margin-bottom: 3rem; padding-bottom: 2rem; border-bottom: 1px solid #d6d3d1; }
    h1 { font-size: 2.2rem; margin-bottom: 0.4rem; }
    .meta { color: #57534e; font-size: 0.95rem; }
    .synopsis { font-style: italic; color: #44403c; margin-top: 1rem; }
    h2 { font-size: 1.4rem; margin-top: 2.5rem; margin-bottom: 1rem; }
    p { margin: 0 0 1.1rem; text-indent: 0; }
    hr { border: 0; border-top: 1px solid #e7e5e4; margin: 2.5rem 0; }
    @media print { body { margin: 1.5cm; } .chapter { page-break-after: always; } .chapter:last-child { page-break-after: auto; } }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(novel.title)}</h1>
    <div class="meta">${escapeHtml(novel.genre)} · ${escapeHtml(novel.language)}</div>
    ${novel.synopsis ? `<p class="synopsis">${escapeHtml(novel.synopsis)}</p>` : ''}
    ${guide?.premise ? `<p class="meta"><strong>Premise:</strong> ${escapeHtml(guide.premise)}</p>` : ''}
  </header>
  ${chaptersHtml}
</body>
</html>`;
}

export function formatCharactersCsv(characters: Character[]): string {
  const header = ['Name', 'Role', 'Status', 'Age', 'Voice Style', 'First Appearance', 'Personality', 'Motivation', 'Secrets'];
  const rows = characters.map((c) =>
    [
      csvCell(c.name),
      csvCell(c.role),
      csvCell(c.status || 'Active'),
      csvCell(c.age),
      csvCell(c.voiceStyle || ''),
      csvCell(c.firstAppearance || ''),
      csvCell(c.personality),
      csvCell(c.motivation),
      csvCell(c.secrets),
    ].join(',')
  );
  return [header.join(','), ...rows].join('\n');
}

export function formatTimelineCsv(timeline: TimelineEvent[]): string {
  const header = ['Order', 'Phase', 'Title', 'Description', 'Characters Involved'];
  const sorted = timeline.slice().sort((a, b) => a.chronologyOrder - b.chronologyOrder);
  const rows = sorted.map((ev) =>
    [
      csvCell(ev.chronologyOrder),
      csvCell(ev.actOrPhase),
      csvCell(ev.title),
      csvCell(ev.description),
      csvCell((ev.charactersInvolved || []).join('; ')),
    ].join(',')
  );
  return [header.join(','), ...rows].join('\n');
}

export function buildSingleProjectExportJson(novel: Novel): string {
  const payload = {
    schemaVersion: 3,
    exportType: 'single-project',
    exportedAt: new Date().toISOString(),
    project: novel,
    storyBible: StorageService.getStoryBible(novel.id),
    characters: StorageService.getCharacters(novel.id),
    chapters: StorageService.getChapters(novel.id),
    world: StorageService.getWorld(novel.id),
    timeline: StorageService.getTimeline(novel.id),
    research: StorageService.getResearch(novel.id),
    canonFacts: StorageService.getCanonFacts(novel.id),
    plotThreads: StorageService.getPlotThreads(novel.id),
    styleProfile: StorageService.getStyleProfile(novel.id),
    conversations: StorageService.getConversations(novel.id),
    projectFiles: StorageService.getProjectFiles(novel.id),
  };
  return JSON.stringify(payload, null, 2);
}

export const ExportModal: React.FC<ExportModalProps> = ({ novel, onClose }) => {
  const allChapters = StorageService.getChapters(novel.id)
    .slice()
    .sort((a, b) => a.chapterNumber - b.chapterNumber);
  const [scope, setScope] = useState<'all' | 'chapter'>('all');
  const [selectedChapterId, setSelectedChapterId] = useState<string>(allChapters[0]?.id || '');
  const [statusMessage, setStatusMessage] = useState('');
  const [statusIsError, setStatusIsError] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogAccessibility(true, dialogRef);

  const showStatus = (msg: string, isError = false) => {
    setStatusMessage(msg);
    setStatusIsError(isError);
  };

  const runExportAction = async (fn: () => void | Promise<void>, successMessage?: string) => {
    try {
      await fn();
      if (successMessage) showStatus(successMessage, false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Export could not be generated in this browser.';
      showStatus(msg.replace(/\s+at\s+.*$/gm, '').trim(), true);
    }
  };

  const slug = safeSlug(novel.title);

  const getScopedChapters = (): Chapter[] => {
    if (scope === 'chapter' && selectedChapterId) {
      const target = allChapters.find((c) => c.id === selectedChapterId);
      return target ? [target] : allChapters;
    }
    return allChapters;
  };

  const getScopeSuffix = (): string => {
    if (scope === 'chapter') {
      const ch = allChapters.find((c) => c.id === selectedChapterId);
      if (ch) return `chapter-${ch.chapterNumber}`;
    }
    return 'manuscript';
  };

  const handleDownloadJSON = async () => {
    await runExportAction(async () => {
      const jsonStr = await StorageService.exportAllDataAsync();
      triggerDownload(jsonStr, `ai-novel-studio-backup-${new Date().toISOString().slice(0, 10)}.json`, 'application/json');
    }, 'Complete studio backup (.json) exported locally.');
  };

  const handleDownloadSingleProjectJSON = async () => {
    await runExportAction(async () => {
      const jsonStr = buildSingleProjectExportJson(novel);
      triggerDownload(jsonStr, `${slug}-project-export.json`, 'application/json');
      await StorageService.recordBackupExport();
    }, `Single project archive for "${novel.title}" exported locally.`);
  };

  const handleDownloadDocx = () => {
    void runExportAction(() => {
      const chapters = getScopedChapters();
      const sections: DocxSection[] = chapters.map((ch) => ({
        heading: `Chapter ${ch.chapterNumber}: ${ch.title}`,
        paragraphs: (ch.content || '[No content yet]').split(/\n{2,}/),
      }));
      const blob = buildDocxBlob(
        novel.title,
        `${novel.genre} · ${novel.language}`,
        sections
      );
      triggerBlobDownload(blob, `${slug}-${getScopeSuffix()}.docx`);
    }, 'Word (.docx) export generated locally.');
  };

  const handlePrintPdf = () => {
    const chapters = getScopedChapters();
    const guide = StorageService.getStoryBible(novel.id);
    const html = formatManuscriptHtml(novel, chapters, guide);

    try {
      const iframe = document.createElement('iframe');
      iframe.style.position = 'fixed';
      iframe.style.right = '0';
      iframe.style.bottom = '0';
      iframe.style.width = '0';
      iframe.style.height = '0';
      iframe.style.border = '0';
      iframe.setAttribute('aria-hidden', 'true');
      iframe.srcdoc = html;
      document.body.appendChild(iframe);

      const cleanup = () => {
        if (iframe.parentNode) {
          iframe.parentNode.removeChild(iframe);
        }
      };

      iframe.onload = () => {
        const win = iframe.contentWindow;
        if (!win || typeof win.print !== 'function') {
          cleanup();
          showStatus('Print dialog is unavailable in this browser. Use Printable HTML (.html) instead.', true);
          return;
        }
        win.addEventListener('afterprint', cleanup, { once: true });
        win.focus();
        win.print();
        setTimeout(cleanup, 60000);
      };
      showStatus('Opening browser Print / Save as PDF dialog...', false);
    } catch {
      showStatus('Unable to launch print preview. Download Printable HTML (.html) and print from your browser.', true);
    }
  };

  const handleDownloadMarkdown = () => {
    const chapters = getScopedChapters();
    const guide = StorageService.getStoryBible(novel.id);
    const characters = StorageService.getCharacters(novel.id);

    let md = `# ${novel.title}\n\n`;
    md += `${novel.genre} · ${novel.language}\n\n`;
    if (novel.synopsis) md += `> ${novel.synopsis}\n\n`;
    if (scope === 'all' && (guide.premise || guide.setting)) {
      md += `## Story Guide\n`;
      if (guide.premise) md += `- **Premise:** ${guide.premise}\n`;
      if (guide.setting) md += `- **Setting:** ${guide.setting}\n`;
      md += `\n`;
    }
    if (scope === 'all' && characters.length > 0) {
      md += `## Characters\n`;
      characters.forEach((c) => {
        md += `- **${c.name}** (${c.role}): ${c.personality || c.motivation || ''}\n`;
      });
      md += `\n`;
    }
    md += `---\n\n`;
    chapters.forEach((ch) => {
      md += `## Chapter ${ch.chapterNumber}: ${ch.title}\n\n${ch.content || '*[No content yet]*'}\n\n`;
    });
    void runExportAction(() => {
      triggerDownload(md, `${slug}-${getScopeSuffix()}.md`, 'text/markdown');
    }, 'Markdown (.md) exported locally.');
  };

  const handleDownloadHtml = () => {
    void runExportAction(() => {
      const chapters = getScopedChapters();
      const guide = StorageService.getStoryBible(novel.id);
      triggerDownload(formatManuscriptHtml(novel, chapters, guide), `${slug}-${getScopeSuffix()}.html`, 'text/html');
    }, 'Printable HTML (.html) exported locally.');
  };

  const handleDownloadPlainText = () => {
    void runExportAction(() => {
      const chapters = getScopedChapters();
      let txt = `${novel.title.toUpperCase()}\n${novel.genre} | ${novel.language}\n\n`;
      chapters.forEach((ch) => {
        txt += `CHAPTER ${ch.chapterNumber}: ${ch.title}\n${'='.repeat(40)}\n\n${ch.content || ''}\n\n\n`;
      });
      triggerDownload(txt, `${slug}-${getScopeSuffix()}.txt`, 'text/plain');
    }, 'Plain text (.txt) exported locally.');
  };

  const handleDownloadStoryGuideDocx = () => {
    void runExportAction(() => {
      const guide = StorageService.getStoryBible(novel.id);
      const sections: DocxSection[] = [];
      if (guide.premise) sections.push({ heading: 'Premise', paragraphs: [guide.premise] });
      if (guide.setting) sections.push({ heading: 'Setting', paragraphs: [guide.setting] });
      if (guide.narrativePerspective) sections.push({ heading: 'Narrative Perspective', paragraphs: [guide.narrativePerspective] });
      if (guide.themes?.length) sections.push({ heading: 'Themes', paragraphs: guide.themes.map((t) => `• ${t}`) });
      if (guide.storyRules?.length) sections.push({ heading: 'World Rules', paragraphs: guide.storyRules.map((r) => `• ${r}`) });
      (guide.customSections || []).forEach((s) => {
        sections.push({ heading: s.title, paragraphs: s.content.split(/\n{2,}/) });
      });
      const blob = buildDocxBlob(`Story Guide: ${novel.title}`, `${novel.genre} · ${novel.language}`, sections);
      triggerBlobDownload(blob, `${slug}-story-guide.docx`);
    }, 'Story Guide (.docx) exported locally.');
  };

  const handleDownloadCharactersDocx = () => {
    void runExportAction(() => {
      const chars = StorageService.getCharacters(novel.id);
      const sections: DocxSection[] = chars.map((c) => ({
        heading: `${c.name} (${c.role})`,
        paragraphs: [
          c.age ? `Age: ${c.age}` : '',
          c.status ? `Status: ${c.status}` : '',
          c.voiceStyle ? `Voice Style: ${c.voiceStyle}` : '',
          c.appearance ? `Appearance: ${c.appearance}` : '',
          c.personality ? `Personality: ${c.personality}` : '',
          c.motivation ? `Motivation: ${c.motivation}` : '',
          c.background ? `Background: ${c.background}` : '',
          c.relationships ? `Relationships: ${c.relationships}` : '',
          c.arc ? `Character Arc: ${c.arc}` : '',
          c.developmentNotes ? `Development Notes: ${c.developmentNotes}` : '',
        ].filter(Boolean),
      }));
      const blob = buildDocxBlob(`Character Sheets: ${novel.title}`, `${chars.length} Characters`, sections);
      triggerBlobDownload(blob, `${slug}-characters.docx`);
    }, 'Characters (.docx) exported locally.');
  };

  const handleDownloadStoryGuide = () => {
    void runExportAction(() => {
      const guide = StorageService.getStoryBible(novel.id);
      let md = `# Story Guide: ${novel.title}\n\n`;
      if (guide.premise) md += `## Premise\n${guide.premise}\n\n`;
      if (guide.setting) md += `## Setting\n${guide.setting}\n\n`;
      if (guide.narrativePerspective) md += `## Narrative Perspective\n${guide.narrativePerspective}\n\n`;
      if (guide.themes?.length) md += `## Themes\n${guide.themes.map((t) => `- ${t}`).join('\n')}\n\n`;
      if (guide.storyRules?.length) md += `## World Rules\n${guide.storyRules.map((r) => `- ${r}`).join('\n')}\n\n`;
      if (guide.customSections?.length) {
        guide.customSections.forEach((s) => {
          md += `## ${s.title}\n${s.content}\n\n`;
        });
      }
      triggerDownload(md, `${slug}-story-guide.md`, 'text/markdown');
    }, 'Story Guide (.md) exported locally.');
  };

  const handleDownloadCharacters = () => {
    void runExportAction(() => {
      const chars = StorageService.getCharacters(novel.id);
      let md = `# Character Sheets: ${novel.title}\n\n`;
      chars.forEach((c) => {
        md += `## ${c.name} (${c.role})\n`;
        if (c.age) md += `- **Age:** ${c.age}\n`;
        if (c.voiceStyle) md += `- **Voice Style:** ${c.voiceStyle}\n`;
        if (c.appearance) md += `- **Appearance:** ${c.appearance}\n`;
        if (c.personality) md += `- **Personality:** ${c.personality}\n`;
        if (c.motivation) md += `- **Motivation:** ${c.motivation}\n`;
        if (c.background) md += `- **Background:** ${c.background}\n`;
        if (c.relationships) md += `- **Relationships:** ${c.relationships}\n`;
        if (c.arc) md += `- **Arc:** ${c.arc}\n`;
        md += `\n`;
      });
      triggerDownload(md, `${slug}-characters.md`, 'text/markdown');
    }, 'Character sheets (.md) exported locally.');
  };

  const handleDownloadCharactersCsv = () => {
    void runExportAction(() => {
      const chars = StorageService.getCharacters(novel.id);
      triggerDownload(formatCharactersCsv(chars), `${slug}-characters.csv`, 'text/csv');
    }, 'Characters (.csv) exported locally.');
  };

  const handleDownloadTimeline = () => {
    void runExportAction(() => {
      const timeline = StorageService.getTimeline(novel.id).slice().sort((a, b) => a.chronologyOrder - b.chronologyOrder);
      let md = `# Timeline: ${novel.title}\n\n`;
      timeline.forEach((ev) => {
        md += `### #${ev.chronologyOrder} · ${ev.actOrPhase} — ${ev.title}\n${ev.description}\n\n`;
      });
      triggerDownload(md, `${slug}-timeline.md`, 'text/markdown');
    }, 'Timeline (.md) exported locally.');
  };

  const handleDownloadTimelineCsv = () => {
    void runExportAction(() => {
      const timeline = StorageService.getTimeline(novel.id);
      triggerDownload(formatTimelineCsv(timeline), `${slug}-timeline.csv`, 'text/csv');
    }, 'Timeline (.csv) exported locally.');
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="Export and Local Backup"
      className="fixed inset-0 bg-black/55 backdrop-blur-sm z-50 flex items-end sm:items-center justify-center p-0 sm:p-4"
    >
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-t-3xl sm:rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between pb-3 border-b border-zinc-200 dark:border-zinc-800">
          <div className="flex items-center gap-2.5">
            <Download className="w-5 h-5 text-indigo-700 dark:text-indigo-400" />
            <h3 className="font-display font-semibold text-lg text-zinc-900 dark:text-zinc-100">
              Export & Local Backup
            </h3>
          </div>
          <button
            onClick={onClose}
            aria-label="Close export modal"
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <p className="text-xs text-zinc-600 dark:text-zinc-400">
          Project: <strong className="text-zinc-900 dark:text-zinc-100">{novel.title}</strong>. API keys are never included in exports or backups.
        </p>

        {/* Export Scope Toggle */}
        {allChapters.length > 0 && (
          <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2">
            <div className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-400">
              Manuscript Export Scope
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setScope('all')}
                className={`min-h-[40px] px-3 rounded-lg border text-xs font-medium ${
                  scope === 'all'
                    ? 'bg-indigo-700 text-white border-indigo-700'
                    : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300'
                }`}
              >
                Complete Manuscript ({allChapters.length} ch)
              </button>
              <button
                type="button"
                onClick={() => setScope('chapter')}
                className={`min-h-[40px] px-3 rounded-lg border text-xs font-medium ${
                  scope === 'chapter'
                    ? 'bg-indigo-700 text-white border-indigo-700'
                    : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300'
                }`}
              >
                Selected Chapter Only
              </button>
            </div>
            {scope === 'chapter' && (
              <select
                aria-label="Choose chapter to export"
                value={selectedChapterId}
                onChange={(e) => setSelectedChapterId(e.target.value)}
                className="w-full min-h-[40px] bg-white dark:bg-zinc-900 border border-zinc-300 dark:border-zinc-700 rounded-lg px-2.5 text-xs"
              >
                {allChapters.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    Chapter {ch.chapterNumber}: {ch.title}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}

        {allChapters.length > 0 && (
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => setShowPreview(!showPreview)}
              className="text-xs font-medium text-indigo-700 dark:text-indigo-400 hover:underline flex items-center gap-1.5"
            >
              <Eye className="w-3.5 h-3.5" />
              {showPreview ? 'Hide Export Preview' : 'Preview Export Output'}
            </button>
            {showPreview && (
              <div className="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2 max-h-48 overflow-y-auto text-xs">
                {(() => {
                  const scoped = getScopedChapters();
                  const totalWords = scoped.reduce((sum, c) => sum + (c.wordCount || 0), 0);
                  const first = scoped[0];
                  return (
                    <>
                      <div className="font-display font-semibold text-sm text-zinc-900 dark:text-zinc-100">
                        {novel.title}
                      </div>
                      <div className="text-[11px] font-mono-tabular text-zinc-500">
                        {scoped.length} chapter(s) · {totalWords.toLocaleString()} words · {novel.language}
                      </div>
                      {first && (
                        <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 space-y-1">
                          <div className="font-semibold text-zinc-800 dark:text-zinc-200">
                            Chapter {first.chapterNumber}: {first.title}
                          </div>
                          <p className="font-prose whitespace-pre-wrap text-zinc-600 dark:text-zinc-400 leading-relaxed">
                            {(first.content || '[No content yet]').slice(0, 480)}
                            {(first.content || '').length > 480 ? '...' : ''}
                          </p>
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
            )}
          </div>
        )}

        {statusMessage && (
          <div
            role="status"
            aria-live="polite"
            className={`p-2.5 rounded-xl border text-xs ${
              statusIsError
                ? 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-900/60 text-red-800 dark:text-red-200'
                : 'bg-indigo-50 dark:bg-indigo-950/40 border-indigo-200 dark:border-indigo-800 text-indigo-800 dark:text-indigo-200'
            }`}
          >
            {statusMessage}
          </div>
        )}

        <div className="space-y-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <button
              onClick={handleDownloadDocx}
              className="min-h-[48px] flex items-center gap-3 p-3.5 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/40 hover:bg-indigo-100 dark:hover:bg-indigo-950/70 border border-indigo-200 dark:border-indigo-800 text-left transition-colors"
            >
              <FileType className="w-5 h-5 text-indigo-700 dark:text-indigo-400 shrink-0" />
              <div>
                <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Word (.docx)</div>
                <div className="text-[11px] text-zinc-600 dark:text-zinc-400">
                  {scope === 'chapter' ? 'Selected chapter' : 'Complete manuscript'}
                </div>
              </div>
            </button>

            <button
              onClick={handlePrintPdf}
              className="min-h-[48px] flex items-center gap-3 p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-left transition-colors"
            >
              <Printer className="w-5 h-5 text-indigo-700 dark:text-indigo-400 shrink-0" />
              <div>
                <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Print / Save PDF</div>
                <div className="text-[11px] text-zinc-500 dark:text-zinc-400">Browser print dialog</div>
              </div>
            </button>
          </div>

          <button
            onClick={handleDownloadMarkdown}
            className="w-full min-h-[48px] flex items-center gap-3 p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-left transition-colors"
          >
            <FileText className="w-5 h-5 text-indigo-700 dark:text-indigo-400 shrink-0" />
            <div>
              <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                {scope === 'chapter' ? 'Selected Chapter (Markdown .md)' : 'Full Manuscript (Markdown .md)'}
              </div>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">Chapters, Story Guide, and cast formatted in Markdown</div>
            </div>
          </button>

          <button
            onClick={handleDownloadHtml}
            className="w-full min-h-[48px] flex items-center gap-3 p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-left transition-colors"
          >
            <FileCode className="w-5 h-5 text-indigo-700 dark:text-indigo-400 shrink-0" />
            <div>
              <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Formatted Manuscript (Printable HTML .html)</div>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">Typeset serif reading & print-ready HTML document</div>
            </div>
          </button>

          <button
            onClick={handleDownloadPlainText}
            className="w-full min-h-[48px] flex items-center gap-3 p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-left transition-colors"
          >
            <FileText className="w-5 h-5 text-zinc-600 dark:text-zinc-400 shrink-0" />
            <div>
              <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Plain Text Manuscript (.txt)</div>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">Clean chapter prose for universal word processors</div>
            </div>
          </button>

          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={handleDownloadStoryGuideDocx}
              className="min-h-[42px] flex items-center justify-center gap-1.5 p-2 rounded-xl bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-800 dark:text-zinc-200"
            >
              <BookOpen className="w-3.5 h-3.5" /> Story Guide (.docx)
            </button>
            <button
              onClick={handleDownloadCharactersDocx}
              className="min-h-[42px] flex items-center justify-center gap-1.5 p-2 rounded-xl bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-800 dark:text-zinc-200"
            >
              <Users className="w-3.5 h-3.5" /> Characters (.docx)
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <button
              onClick={handleDownloadStoryGuide}
              className="min-h-[42px] flex items-center justify-center gap-1.5 p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-800 dark:text-zinc-200"
            >
              <BookOpen className="w-3.5 h-3.5" /> Guide (.md)
            </button>
            <button
              onClick={handleDownloadCharacters}
              className="min-h-[42px] flex items-center justify-center gap-1.5 p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-800 dark:text-zinc-200"
            >
              <Users className="w-3.5 h-3.5" /> Cast (.md)
            </button>
            <button
              onClick={handleDownloadTimeline}
              className="min-h-[42px] flex items-center justify-center gap-1.5 p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-800 dark:text-zinc-200"
            >
              <Calendar className="w-3.5 h-3.5" /> Timeline (.md)
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={handleDownloadCharactersCsv}
              className="min-h-[40px] flex items-center justify-center gap-1.5 p-2 rounded-xl bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-800 dark:text-zinc-200"
            >
              <Table className="w-3.5 h-3.5" /> Characters (.csv)
            </button>
            <button
              onClick={handleDownloadTimelineCsv}
              className="min-h-[40px] flex items-center justify-center gap-1.5 p-2 rounded-xl bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-xs font-medium text-zinc-800 dark:text-zinc-200"
            >
              <Table className="w-3.5 h-3.5" /> Timeline (.csv)
            </button>
          </div>

          <button
            onClick={handleDownloadSingleProjectJSON}
            className="w-full min-h-[46px] flex items-center gap-3 p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-zinc-200 dark:border-zinc-800 text-left transition-colors"
          >
            <Database className="w-5 h-5 text-zinc-700 dark:text-zinc-300 shrink-0" />
            <div>
              <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Single Project Archive (JSON)</div>
              <div className="text-xs text-zinc-500 dark:text-zinc-400">Strictly {novel.title} only (no other projects or keys)</div>
            </div>
          </button>

          <button
            onClick={handleDownloadJSON}
            className="w-full min-h-[48px] flex items-center gap-3 p-3.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/40 hover:bg-indigo-100 dark:hover:bg-indigo-950/70 border border-indigo-200 dark:border-indigo-800 text-left transition-colors"
          >
            <Database className="w-5 h-5 text-indigo-700 dark:text-indigo-400 shrink-0" />
            <div>
              <div className="text-sm font-semibold text-indigo-950 dark:text-indigo-100">Complete Studio Backup (JSON)</div>
              <div className="text-xs text-indigo-700 dark:text-indigo-300">All projects, chapters, Story Guides, and Intelligence data from IndexedDB</div>
            </div>
          </button>
        </div>
      </div>
    </div>
  );
};
