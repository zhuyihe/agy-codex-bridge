import { useState } from "react";
import { Button, Spinner } from "glisse";
import { formatNumber, renderDiffHtml } from "../helpers";
import { t } from "../i18n";
import type { BoardController } from "../hooks/boardContract";
import type { ThreadDetail } from "../types";
import { RefreshIcon, SparklesIcon } from "./Icons";

interface FilesDiffViewProps {
  board: BoardController;
  detail: ThreadDetail;
}

export function FilesDiffView({ board, detail }: FilesDiffViewProps) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const files = detail.changed_files || [];
  const hasLineCounts = files.some((f) => f.added != null || f.deleted != null);
  const uncountedCount = files.filter((f) => f.added == null && f.deleted == null).length;
  const totalAdded = files.reduce((sum, f) => sum + (f.added ?? 0), 0);
  const totalDeleted = files.reduce((sum, f) => sum + (f.deleted ?? 0), 0);

  const toggleDiff = (rel: string) => {
    const key = `${detail.thread_id}::${rel}`;
    const nextOpen = !expanded[key];
    setExpanded((prev) => ({ ...prev, [key]: nextOpen }));
    if (nextOpen) {
      void board.loadDiff(detail.thread_id, rel);
    }
  };

  return (
    <div className="reading-col">
      <div className="files-bar">
        <div className="files-bar-left">
          <Button size="sm" icon={<RefreshIcon />} onClick={() => void board.refreshDetail(detail.thread_id)}>
            {t("刷新")}
          </Button>
          {files.length > 0 && (
            <span className="files-summary num">
              <span>{t("改动 {count} 文件", { count: files.length })}</span>
              {hasLineCounts && (
                <>
                  <span>·</span>
                  <span className="stat-add">+{formatNumber(totalAdded)}</span>
                  <span className="stat-del">-{formatNumber(totalDeleted)}</span>
                </>
              )}
              {uncountedCount > 0 && (
                <>
                  <span>·</span>
                  <span className="muted-inline">{t("{count} 项未统计行数", { count: uncountedCount })}</span>
                </>
              )}
            </span>
          )}
        </div>
        {board.canMessageHost && files.length > 0 && (
          <Button
            size="sm"
            variant="filled"
            icon={<SparklesIcon />}
            loading={Boolean(board.reviewingDiff[detail.thread_id])}
            onClick={() => void board.sendDiffReview(detail)}
          >
            {t("全部 Diff 发给 Gemini")}
          </Button>
        )}
      </div>

      {files.length === 0 ? (
        <div className="empty-state">{t("暂无未提交的 Git 改动。")}</div>
      ) : (
        <div className="file-list">
          {files.map((f) => {
            const key = `${detail.thread_id}::${f.rel}`;
            const isOpen = Boolean(expanded[key]);
            const cached = board.diffs[key];
            const isLoading = Boolean(board.diffLoading[key]);
            const err = board.diffErrors[key];
            return (
              <div key={key} className="file-entry">
                <div className="file-row">
                  <span className="file-code">{f.code}</span>
                  <button
                    type="button"
                    className="file-path-link"
                    title={f.rel}
                    onClick={() => void board.openFileInPane(f.uri)}
                  >
                    {f.rel}
                  </button>
                  <span className="file-stats num">
                    {f.added != null && <span className="stat-add">+{f.added}</span>}
                    {f.deleted != null && <span className="stat-del">-{f.deleted}</span>}
                  </span>
                  <Button size="sm" loading={isOpen && isLoading && Boolean(cached)} onClick={() => toggleDiff(f.rel)}>
                    {isOpen ? t("收起") : "Diff"}
                  </Button>
                  {board.canUpdateContext && (
                    <Button
                      size="sm"
                      onClick={() => void board.attachToGemini(detail, f.rel)}
                    >
                      {t("附加上下文")}
                    </Button>
                  )}
                  {board.canMessageHost && (
                    <Button
                      size="sm"
                      loading={Boolean(board.reviewingDiff[key])}
                      onClick={() => void board.sendDiffReview(detail, f.rel)}
                    >
                      {t("审阅")}
                    </Button>
                  )}
                </div>
                {isOpen && (
                  <div className="file-diff-panel">
                    {err && (
                      <div className="diff-notice err">
                        <span>{t("读取 Diff 失败：{error}", { error: err })}</span>
                        <Button size="sm" onClick={() => void board.loadDiff(detail.thread_id, f.rel)}>
                          {t("重试")}
                        </Button>
                      </div>
                    )}
                    {!cached ? (
                      !err && (
                        <div className="diff-notice loading-inline">
                          <Spinner size="sm" aria-label={t("正在读取 Diff...")} />
                          <span>{t("正在读取 Diff...")}</span>
                        </div>
                      )
                    ) : cached.diff ? (
                      <>
                        <pre
                          className="file-diff"
                          tabIndex={0}
                          dangerouslySetInnerHTML={{ __html: renderDiffHtml(cached.diff) }}
                        />
                        {cached.truncated && (
                          <div className="diff-notice">{t("Diff 已截断（前 16,000 字符）")}</div>
                        )}
                      </>
                    ) : (
                      <div className="diff-notice">{t("暂无文本 Diff")}</div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
