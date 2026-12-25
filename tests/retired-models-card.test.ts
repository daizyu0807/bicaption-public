import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelStatus } from '../electron/types.js';
import { RetiredModelsCard, runRetiredCleanup } from '../src/RetiredModelsCard.js';

// Nothing here touches the disk: the card gets made-up models and the delete call is a fake.
const models = [{ key: 'breeze-asr-25', name: 'Breeze', bytes: 3e9 }, { key: 'qwen3-asr', name: 'Qwen3', bytes: 5e8 }];
type Props = Parameters<typeof RetiredModelsCard>[0];

function card(overrides: Partial<Props> = {}) {
  const calls: string[] = [];
  const props: Props = {
    models, disabled: false, confirming: false, error: null,
    onConfirmingChange: (next) => { calls.push(`confirming:${next}`); },
    onDelete: () => { calls.push('delete'); },
    ...overrides,
  };
  return { calls, props, html: renderToStaticMarkup(createElement(RetiredModelsCard, props)) };
}

function buttons(node: ReactNode): ReactElement<{ children: ReactNode; onClick(): void }>[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  const own = node.type === 'button' ? [node as ReactElement<{ children: ReactNode; onClick(): void }>] : [];
  return [...own, ...buttons(node.props.children)];
}

const click = (props: Props, label: string) => {
  const button = buttons(RetiredModelsCard(props)).find((item) => item.props.children === label);
  assert.ok(button, `${label} button`);
  button.props.onClick();
};

test('the first press only asks; deleting takes the second, explicit press', () => {
  const first = card();
  assert.equal(buttons(RetiredModelsCard(first.props)).length, 1);
  click(first.props, '清理已停用的模型');
  assert.deepEqual(first.calls, ['confirming:true'], 'one press must not delete');

  const cancel = card({ confirming: true });
  click(cancel.props, '取消');
  assert.deepEqual(cancel.calls, ['confirming:false']);

  const confirm = card({ confirming: true });
  click(confirm.props, '確定刪除');
  assert.deepEqual(confirm.calls, ['confirming:false', 'delete']);

  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /confirming=\{confirmingCleanup\}/);
  assert.doesNotMatch(app, /deleteRetiredModels\(/, 'the page deletes only through the card');
});

test('the confirmation says the Breeze files are in the shared Hugging Face cache', () => {
  const { html } = card({ confirming: true });
  assert.match(html, /共用的 ~\/\.cache\/huggingface，其他工具若有用到，之後需要重新下載/);
  assert.doesNotMatch(html, /其他模型不受影響/);
  assert.doesNotMatch(card({ confirming: true, models: [models[1]!] }).html, /huggingface/);
});

test('a failed cleanup is reported in the cleanup card and the list is read again', async () => {
  const left = { retired: [models[0]] } as unknown as ModelStatus;
  const result = await runRetiredCleanup({
    deleteRetiredModels: async () => { throw new Error('ENOTEMPTY'); },
    checkModels: async () => left,
  });
  assert.equal(result.status, left);
  assert.doesNotMatch(result.error!, /下載失敗/);
  const { html } = card({ error: result.error });
  assert.match(html, /retired-models[\s\S]*清理失敗/);
  assert.match(card({ models: [], error: result.error }).html, /清理失敗/, 'still said when nothing is left to list');
});
