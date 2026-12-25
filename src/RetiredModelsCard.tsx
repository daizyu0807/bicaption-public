import type { ModelStatus, RetiredModel } from '../electron/types.js';
import { formatDownload } from './model-metrics.js';

/** Deletes the removed engines' files. On failure the list is read again, since some files may already be gone. */
export async function runRetiredCleanup(api: {
  deleteRetiredModels(): Promise<ModelStatus>;
  checkModels(): Promise<ModelStatus>;
}): Promise<{ status: ModelStatus | null; error: string | null }> {
  try {
    return { status: await api.deleteRetiredModels(), error: null };
  } catch {
    return {
      status: await api.checkModels().catch(() => null),
      error: '清理失敗，部分檔案可能已刪除；上列是目前還在硬碟上的模型。',
    };
  }
}

/** No state of its own: the page holds whether the confirmation is open, so the two steps can be tested. */
export function RetiredModelsCard({ models, disabled, confirming, error, onConfirmingChange, onDelete }: {
  models: RetiredModel[];
  disabled: boolean;
  confirming: boolean;
  error: string | null;
  onConfirmingChange: (confirming: boolean) => void;
  onDelete: () => void;
}) {
  if (models.length === 0 && !error) return null;
  // Breeze MLX lives in the Hugging Face cache that other tools read too.
  const sharedCacheNote = models.some((model) => model.key === 'breeze-asr-25')
    ? 'Breeze 精準版放在共用的 ~/.cache/huggingface，其他工具若有用到，之後需要重新下載。'
    : '';
  return (
    <article className="va-card va-card-bodyless retired-models">
      <div className="bc-card-header">
        <h3 className="bc-card-title">清理已停用的模型</h3>
        <p className="bc-card-hint">下列模型已從 App 移除，BiCaption 不會再使用。檔案仍在硬碟上，要不要刪由你決定。{sharedCacheNote}</p>
      </div>
      <div className="bc-card-body">
        <ul>
          {models.map((model) => <li key={model.key}><span>{model.name}</span><span>{formatDownload(Math.round(model.bytes / 1e6))}</span></li>)}
        </ul>
        {error ? <p className="error-text" role="alert">{error}</p> : null}
        {models.length === 0 ? null : confirming ? (
          <div className="retired-models-actions" role="alertdialog" aria-label="確認刪除已停用的模型">
            <strong>確定刪除上列 {models.length} 個模型的檔案？刪除後無法復原。{sharedCacheNote}</strong>
            <button className="bc-btn" type="button" onClick={() => onConfirmingChange(false)}>取消</button>
            <button className="bc-btn bc-btn--danger" type="button" onClick={() => { onConfirmingChange(false); onDelete(); }}>確定刪除</button>
          </div>
        ) : (
          <div className="retired-models-actions">
            <button className="bc-btn bc-btn--danger-outline" type="button" disabled={disabled} onClick={() => onConfirmingChange(true)}>清理已停用的模型</button>
          </div>
        )}
      </div>
    </article>
  );
}
