import { useState, useCallback } from 'react';
import { DocumentTab, ToastType, ExportStyle } from '@/types';
import { exportFileDialog, writeBinaryFile } from '@/lib/native';
import {
  ensureExportPathExtension,
  getExportFilename,
  isExportTargetSameAsSource,
} from '@/lib/documentUtils';
import { useI18n } from '@/i18n';
import { readXmdDocumentTheme } from '@/lib/xmdLayout';

export interface UseExportDocumentResult {
  isExporting: boolean;
  exportingType: 'docx' | 'pdf' | 'html' | 'xmd' | null;
  exportWord: () => Promise<void>;
  exportPdf: () => Promise<void>;
  exportHtml: () => Promise<void>;
  exportXmd: () => Promise<void>;
  copyRichText: () => Promise<void>;
}

export interface UseExportDocumentOptions {
  /** Inline local images as data URLs in the exported HTML. */
  embedImages?: boolean;
  /**
   * Optional saved export theme. Undefined keeps the legacy exporter
   * appearance; Word/PDF/HTML all receive the same style object.
   */
  style?: ExportStyle;
}

export function useExportDocument(
  activeTab: DocumentTab | undefined,
  showToast: (message: string, type?: ToastType, duration?: number) => string,
  { embedImages = false, style: globalStyle }: UseExportDocumentOptions = {}
): UseExportDocumentResult {
  const { t, language } = useI18n();
  const [isExporting, setIsExporting] = useState(false);
  const [exportingType, setExportingType] = useState<'docx' | 'pdf' | 'html' | 'xmd' | null>(null);
  const style = (activeTab && readXmdDocumentTheme(activeTab.content)) ?? globalStyle;

  const exportWord = useCallback(async () => {
    if (!activeTab || isExporting) return;

    try {
      const defaultName = getExportFilename(activeTab.title, 'docx');
      const targetPath = await exportFileDialog('docx', defaultName);

      // User canceled dialog
      if (!targetPath) {
        return;
      }

      setIsExporting(true);
      setExportingType('docx');
      showToast(t('toasts.exportingWord'), 'info', 2000);

      const { exportMarkdownToDocx } = await import('@/lib/export/docxExporter');
      const docxBytes = await exportMarkdownToDocx(
        activeTab.content,
        activeTab.title,
        language,
        style,
        { sourceFilePath: activeTab.filePath || undefined }
      );
      await writeBinaryFile(targetPath, docxBytes);

      if (targetPath.startsWith('browser://')) {
        showToast(t('toasts.wordDownloadStarted'), 'success', 3000);
      } else {
        showToast(t('toasts.wordExportSuccess', { path: targetPath }), 'success', 4000);
      }
    } catch (err: unknown) {
      const msg = typeof err === 'string' ? err : (err as Error)?.message || 'Export failed';
      showToast(t('toasts.wordExportFailed', { error: msg }), 'error', 5000);
    } finally {
      setIsExporting(false);
      setExportingType(null);
    }
  }, [activeTab, isExporting, language, showToast, style, t]);

  const exportPdf = useCallback(async () => {
    if (!activeTab || isExporting) return;

    try {
      const defaultName = getExportFilename(activeTab.title, 'pdf');
      const targetPath = await exportFileDialog('pdf', defaultName);

      // User canceled dialog
      if (!targetPath) {
        return;
      }

      setIsExporting(true);
      setExportingType('pdf');
      showToast(t('toasts.exportingPdf'), 'info', 3000);

      const { exportMarkdownToPdf } = await import('@/lib/export/pdfExporter');
      await exportMarkdownToPdf(
        activeTab.content,
        activeTab.title,
        targetPath,
        activeTab.filePath || undefined,
        language,
        style
      );

      if (targetPath.startsWith('browser://')) {
        showToast(t('toasts.pdfPreviewOpened'), 'success', 3000);
      } else {
        showToast(t('toasts.pdfExportSuccess', { path: targetPath }), 'success', 4000);
      }
    } catch (err: unknown) {
      const msg = typeof err === 'string' ? err : (err as Error)?.message || 'Export failed';
      showToast(t('toasts.pdfExportFailed', { error: msg }), 'error', 5000);
    } finally {
      setIsExporting(false);
      setExportingType(null);
    }
  }, [activeTab, isExporting, language, showToast, style, t]);

  const exportHtml = useCallback(async () => {
    if (!activeTab || isExporting) return;

    try {
      const defaultName = getExportFilename(activeTab.title, 'html');
      const targetPath = await exportFileDialog('html', defaultName);

      // User canceled dialog
      if (!targetPath) {
        return;
      }

      setIsExporting(true);
      setExportingType('html');
      showToast(t('toasts.exportingHtml'), 'info', 2000);

      const { exportMarkdownToHtml } = await import('@/lib/export/htmlExporter');
      const resolveImage = embedImages
        ? await (
            await import('@/lib/export/embedImages')
          ).createLocalImageResolver(activeTab.filePath)
        : undefined;
      await exportMarkdownToHtml(
        activeTab.content,
        activeTab.title,
        targetPath,
        {
          sourceFilePath: activeTab.filePath || undefined,
          lang: language,
          resolveImage,
          style,
        }
      );

      if (targetPath.startsWith('browser://')) {
        showToast(t('toasts.htmlDownloadStarted'), 'success', 3000);
      } else {
        showToast(t('toasts.htmlExportSuccess', { path: targetPath }), 'success', 4000);
      }
    } catch (err: unknown) {
      const msg = typeof err === 'string' ? err : (err as Error)?.message || 'Export failed';
      showToast(t('toasts.htmlExportFailed', { error: msg }), 'error', 5000);
    } finally {
      setIsExporting(false);
      setExportingType(null);
    }
  }, [activeTab, embedImages, isExporting, language, showToast, style, t]);

  const exportXmd = useCallback(async () => {
    if (!activeTab || isExporting) return;

    try {
      const defaultName = getExportFilename(activeTab.title, 'xmd');
      const chosenPath = await exportFileDialog('xmd', defaultName);

      // User canceled dialog
      if (!chosenPath) {
        return;
      }

      // Guarantee the bundle keeps its .xmd extension even if the dialog
      // returned a bare name, then refuse to overwrite the source Markdown file.
      const targetPath = ensureExportPathExtension(chosenPath, 'xmd');
      if (isExportTargetSameAsSource(targetPath, activeTab.filePath)) {
        throw new Error(t('toasts.xmdSourceOverwriteBlocked'));
      }

      setIsExporting(true);
      setExportingType('xmd');
      showToast(t('toasts.exportingXmd'), 'info', 2000);

      const { exportMarkdownToXmd } = await import('@/lib/export/xmdExporter');
      const xmdBytes = await exportMarkdownToXmd(activeTab.content, activeTab.title, {
        sourceFilePath: activeTab.filePath || null,
      });
      await writeBinaryFile(targetPath, xmdBytes);

      if (targetPath.startsWith('browser://')) {
        showToast(t('toasts.xmdDownloadStarted'), 'success', 3000);
      } else {
        showToast(t('toasts.xmdExportSuccess', { path: targetPath }), 'success', 4000);
      }
    } catch (err: unknown) {
      const msg = typeof err === 'string' ? err : (err as Error)?.message || 'Export failed';
      showToast(t('toasts.xmdExportFailed', { error: msg }), 'error', 5000);
    } finally {
      setIsExporting(false);
      setExportingType(null);
    }
  }, [activeTab, isExporting, showToast, t]);

  const copyRichText = useCallback(async () => {
    if (!activeTab) return;
    try {
      const { buildRichTextHtml, copyHtmlToClipboard } = await import('@/lib/export/richText');
      const { stripXmdReviews } = await import('@/lib/xmdReview');
      const resolveImage = activeTab.filePath
        ? await (
            await import('@/lib/export/embedImages')
          ).createLocalImageResolver(activeTab.filePath)
        : undefined;
      const html = await buildRichTextHtml(activeTab.content, language, { resolveImage });
      await copyHtmlToClipboard(html, stripXmdReviews(activeTab.content));
      showToast(t('toasts.richTextCopied'), 'success', 3000);
    } catch (err: unknown) {
      const msg = typeof err === 'string' ? err : (err as Error)?.message || 'Copy failed';
      showToast(t('toasts.richTextCopyFailed', { error: msg }), 'error', 5000);
    }
  }, [activeTab, language, showToast, t]);

  return {
    isExporting,
    exportingType,
    exportWord,
    exportPdf,
    exportHtml,
    exportXmd,
    copyRichText,
  };
}
