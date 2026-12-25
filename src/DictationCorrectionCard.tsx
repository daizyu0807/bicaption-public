import { useCallback, useEffect, useState } from 'react';
import { PROMOTE_AT } from '../electron/dictation-correction-constants.js';
import type { DictationCorrectionPair, DictationLearningRecord, DictationStoredCorrection } from '../electron/types.js';

const RECENT_LIMIT = 5;

const arrow = (pair: DictationCorrectionPair) => `${pair.wrong} → ${pair.right}`;

export function DictationCorrectionCard({ active, dictionaryEnabled }: { active: boolean; dictionaryEnabled: boolean }) {
  const [records, setRecords] = useState<DictationLearningRecord[]>([]);
  const [corrections, setCorrections] = useState<DictationStoredCorrection[]>([]);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [messages, setMessages] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const [nextRecords, nextCorrections] = await Promise.all([window.app.listDictationLearningRecords(), window.app.listDictationCorrections()]);
    setRecords(nextRecords.filter((record) => record.finalText.trim()).slice(0, RECENT_LIMIT));
    setCorrections([...nextCorrections].sort((a, b) => b.lastAtMs - a.lastAtMs));
  }, []);

  useEffect(() => {
    if (!active) return;
    void reload().catch(() => undefined);
  }, [active, reload]);

  async function submit(record: DictationLearningRecord) {
    const text = (edits[record.id] ?? '').trim();
    if (!text) return;
    setBusyId(record.id);
    try {
      const outcome = await window.app.submitDictationCorrection(record.id, text);
      const parts: string[] = [];
      if (outcome.ready.length) parts.push(`已累積 ${PROMOTE_AT} 次，等你在右邊確認：${outcome.ready.map(arrow).join('、')}`);
      const learning = outcome.pairs.filter((pair) => !outcome.ready.some((item) => item.wrong === pair.wrong && item.right === pair.right));
      if (learning.length) parts.push(`已記錄：${learning.map(arrow).join('、')}（累積 ${PROMOTE_AT} 次後會請你確認）`);
      for (const item of outcome.skipped) parts.push(`${arrow(item)} 沒有加入：${item.reason === 'conflict' ? '字典裡已有不同的寫法' : '字典裡已有這條規則'}`);
      if (!parts.length) parts.push('沒有可以學習的詞；只改標點、只增刪字，或太短的修改不會被記住。');
      setMessages((current) => ({ ...current, [record.id]: parts.join(' ') }));
      await reload();
    } catch {
      setMessages((current) => ({ ...current, [record.id]: '儲存失敗，請再試一次。' }));
    } finally {
      setBusyId(null);
    }
  }

  async function confirm(pair: DictationCorrectionPair) {
    const result = await window.app.confirmDictationCorrection({ wrong: pair.wrong, right: pair.right });
    setCorrections([...result.corrections].sort((a, b) => b.lastAtMs - a.lastAtMs));
  }

  async function remove(pair: DictationCorrectionPair) {
    const result = await window.app.removeDictationCorrection({ wrong: pair.wrong, right: pair.right });
    setCorrections([...result.corrections].sort((a, b) => b.lastAtMs - a.lastAtMs));
  }

  return (
    <article className="va-card va-card-bodyless va-card-feature dictation-memory-card">
      <div className="bc-card-header">
        <h3 className="bc-card-title">修正記憶</h3>
        <p className="bc-card-hint">改正最近的聽寫結果，同樣的修正出現 {PROMOTE_AT} 次會請你確認，確認後才加入字典規則，之後聽寫會直接套用。</p>
      </div>
      <div className="bc-card-body">
        {!dictionaryEnabled && <p className="bc-card-hint">字典功能目前關閉，學到的規則不會套用。</p>}
        <div className="dictation-memory-grid">
          <section className="dictation-memory-section" aria-label="最近的聽寫">
            <h4 className="dictation-memory-heading">最近的聽寫</h4>
              {records.length === 0 ? (
                <p className="bc-card-hint">還沒有聽寫紀錄。聽寫一次之後，結果會出現在這裡。</p>
              ) : (
                <div className="dictation-learning-list">
                  {records.map((record) => {
                    const value = edits[record.id] ?? record.correctedText ?? record.finalText;
                    const unchanged = value.trim() === (record.correctedText ?? record.finalText).trim();
                    return (
                      <div className="dictation-learning-item" key={record.id}>
                        <div className="dictation-learning-item-head">
                          <span>{new Date(record.createdAtMs).toLocaleString()}</span>
                        </div>
                        <textarea
                          rows={2}
                          value={value}
                          onChange={(event) => setEdits((current) => ({ ...current, [record.id]: event.target.value }))}
                          spellCheck={false}
                        />
                        <div className="dictation-correction-actions">
                          <span className="dictation-learning-label">{messages[record.id] ?? ''}</span>
                          <button
                            type="button"
                            className="bc-btn"
                            disabled={unchanged || busyId === record.id}
                            onClick={() => { void submit(record); }}
                          >
                            記住這個修正
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
          </section>
          <section className="dictation-memory-section" aria-label="已學到的修正">
            <h4 className="dictation-memory-heading">已學到的修正</h4>
            {corrections.length === 0 ? (
              <p className="bc-card-hint">還沒有學到任何修正。在左邊改正聽寫結果並按「記住這個修正」，累積到 {PROMOTE_AT} 次後由你確認是否套用。</p>
            ) : (
              <div className="dictation-learning-list">
                {corrections.map((item) => (
                  <div className="va-row" key={`${item.wrong}\u0000${item.right}`}>
                    <div className="va-row-copy">
                      <strong>{arrow(item)}</strong>
                      <p>{item.promoted ? `已套用 · 出現 ${item.count} 次` : item.pending ? `待確認 · 出現 ${item.count} 次` : `累積中 · ${item.count}/${PROMOTE_AT}`}</p>
                    </div>
                    {item.pending && !item.promoted && (
                      <button type="button" className="bc-btn" onClick={() => { void confirm(item); }}>套用</button>
                    )}
                    <button type="button" className="bc-btn" onClick={() => { void remove(item); }}>{item.promoted ? '移除' : '忽略'}</button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </article>
  );
}
