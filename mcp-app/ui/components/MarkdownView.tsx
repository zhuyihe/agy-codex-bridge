import { memo, useMemo } from "react";
import type { Locale } from "../i18n";
import { renderSafeMarkdown } from "../markdown";

interface MarkdownViewProps {
  content: string;
  locale: Locale;
  className?: string;
}

export const MarkdownView = memo(function MarkdownView({
  content,
  locale,
  className = "md-body",
}: MarkdownViewProps) {
  const html = useMemo(() => renderSafeMarkdown(content), [content, locale]);
  return <div className={className} dangerouslySetInnerHTML={{ __html: html }} />;
});
