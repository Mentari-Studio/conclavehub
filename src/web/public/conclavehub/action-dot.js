import { html } from './vendor/htm-preact-standalone-3.1.1.js';

export function ActionDot() {
  return html`<span class="action-dot" aria-hidden="true"></span>`;
}

export function actionLabel(label, count) {
  return count ? label + ', ' + count + (count === 1 ? ' action needed' : ' actions needed') : label;
}

export function taskNeedsAction(task) {
  return task.state === 'failed' || task.state === 'review' || task.waiting === 'budget';
}
