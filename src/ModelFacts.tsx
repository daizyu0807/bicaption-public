import { DEFAULT_ENGINES, type EngineFeature } from '../electron/default-engines.js';
import {
  compareOrder, engineMetrics, formatCer, formatDownload, formatMemory, formatSeconds, NOT_MEASURED, type EngineMetrics,
} from './model-metrics.js';

export const FEATURE_NAMES: Record<EngineFeature, string> = { subtitle: '雙語字幕', meeting: '會議字幕', dictation: '語音輸入' };
const FEATURES = Object.keys(FEATURE_NAMES) as EngineFeature[];

const defaultFeatures = (engine: string) => FEATURES.filter((feature) => DEFAULT_ENGINES[feature] === engine);

export function DefaultTags({ engine }: { engine: string }) {
  const used = defaultFeatures(engine);
  if (!used.length) return null;
  // One tag however many features share the engine, so it stays on the title line.
  return <div className="model-tags"><span className="model-tag">{used.length === FEATURES.length ? '全部功能' : used.map((feature) => FEATURE_NAMES[feature]).join('・')}預設</span></div>;
}

const featureList = (metrics: EngineMetrics) => FEATURES.filter((feature) => metrics.features.includes(feature)).map((feature) => FEATURE_NAMES[feature]).join('、');

/** The three lines of a model card, in the same order on every card. The full breakdown is in the comparison table. */
export function EngineFacts({ engine }: { engine: string }) {
  const metrics = engineMetrics(engine);
  if (!metrics) return null;
  const download = metrics.downloadMB === null ? '免下載' : `下載 ${formatDownload(metrics.downloadMB)}`;
  const figures = !metrics.cer && metrics.p90Ms === null && metrics.peakMemoryMiB === null
    ? ['字錯率、速度、記憶體：尚未實測', download]
    : [
      metrics.cer ? formatCer(metrics.cer.all) : `字錯率${NOT_MEASURED}`,
      `${formatSeconds(metrics.p90Ms)}出字`,
      `記憶體 ${formatMemory(metrics.peakMemoryMiB)}`,
      download,
    ];
  return (
    <div className="model-facts">
      <p className="model-facts-key">{figures.map((figure) => <span key={figure}>{figure}</span>)}</p>
      <p>語言：{metrics.languages}</p>
      <p>功能：{featureList(metrics)}</p>
      {metrics.offline.startsWith('需網路') ? <p className="model-facts-network">{metrics.offline}</p> : null}
    </div>
  );
}

const percent = (value: number | undefined) => (value === undefined ? '—' : `${value.toFixed(1)}%`);

export function ModelComparison() {
  const short = (value: string) => (value === NOT_MEASURED ? '—' : value);
  return (
    <article className="va-card va-card-bodyless model-compare">
      <div className="bc-card-header">
        <h3 className="bc-card-title">模型比較</h3>
        <p className="bc-card-hint">字錯率越低越好（8% 約是每 100 字錯 8 字），依整體字錯率由低到高排列；「—」是尚未實測。</p>
      </div>
      <div className="bc-card-body">
        <div className="model-compare-scroll">
          <table>
            <thead>
              <tr><th scope="col">模型</th><th scope="col">預設用於</th><th scope="col">字錯率</th><th scope="col">純中文</th><th scope="col">中英夾雜</th><th scope="col">出字時間</th><th scope="col">記憶體</th><th scope="col">下載</th></tr>
            </thead>
            <tbody>
              {compareOrder().map((key) => {
                const metrics = engineMetrics(key)!;
                return (
                  <tr key={key}>
                    <th scope="row">{metrics.name}</th>
                    <td className="model-compare-default">{defaultFeatures(key).map((feature) => FEATURE_NAMES[feature]).join('、')}</td>
                    <td>{percent(metrics.cer?.all)}</td>
                    <td>{percent(metrics.cer?.chinese)}</td>
                    <td>{percent(metrics.cer?.mixed)}</td>
                    <td>{short(formatSeconds(metrics.p90Ms))}</td>
                    <td>{short(formatMemory(metrics.peakMemoryMiB))}</td>
                    <td>{formatDownload(metrics.downloadMB)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="model-compare-note">
          測試條件：114 段真人中文錄音、Apple M2 Pro（16 GB）、2026-12-25；換錄音或換機器，結果會不同。中英夾雜只有 12 段，樣本小。
          出字時間指整段錄音送入後，九成的句子在這個時間內拿到文字。英文準確度沒有量過。
          差距小的模型不代表有高下：目前只確認過 TEA-ASR 在整體與純中文上比 Breeze 錯得少，其他差距沒有做統計檢定。
        </p>
      </div>
    </article>
  );
}
