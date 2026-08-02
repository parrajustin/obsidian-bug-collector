/** Ported from obsidian-drive-sync's tracing module (unchanged behavior). */

import type {AttributeValue} from '@opentelemetry/api';
import {trace} from '@opentelemetry/api';

/** Sets an attribute on the active span. */
export const setAttributeOnActiveSpan = (
  key: string,
  value: AttributeValue,
) => {
  trace.getActiveSpan()?.setAttribute(key, value);
};

/** Sets attributes on the active span. */
export const setAttributesOnActiveSpan = (
  attributes: Record<string, AttributeValue>,
) => {
  trace.getActiveSpan()?.setAttributes(attributes);
};
