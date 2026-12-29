import { createElement as h, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { openKernel } from './engine.mjs';
import { parseI32 } from './protocol.mjs';

const errors = {
  'invalid-i32': 'Use a signed 32-bit integer with no spaces or leading zeroes.',
  'wrong-arity': 'Enter a score and a bonus.',
  'backend-unavailable': 'The selected kernel is unavailable.',
  'invalid-component': 'The WebAssembly asset failed validation.',
  'backend-failed': 'The kernel could not complete the request.',
  deadline: 'The kernel deadline elapsed.',
  busy: 'The kernel is still working.',
  closed: 'The kernel is closed.',
};

function Calculator() {
  const initial = new URL(location.href).searchParams.get('backend') === 'wasm' ? 'webassembly' : 'javascript';
  const [preferred, setPreferred] = useState(initial);
  const [enabled, setEnabled] = useState(true);
  const [values, setValues] = useState(['20', '22']);
  const [ready, setReady] = useState(null);
  const [answer, setAnswer] = useState(null);
  const [working, setWorking] = useState(false);
  const owner = useRef(null);
  const sequence = useRef(0);

  useEffect(() => {
    if (!enabled) return undefined;
    const kernel = openKernel(preferred);
    owner.current = kernel;
    kernel.ready.then(result => {
      if (owner.current === kernel) setReady({ ...result, readyMs: performance.now() });
    });
    return () => {
      if (owner.current === kernel) owner.current = null;
      kernel.close();
    };
  }, [preferred, enabled]);

  function clear() {
    const kernel = owner.current;
    owner.current = null;
    kernel?.close();
    setReady(null);
    setAnswer(null);
    setWorking(false);
  }

  async function calculate(event) {
    event.preventDefault();
    const start = performance.now();
    const kernel = owner.current;
    if (!kernel || working || !ready?.ok) return;
    const parsed = values.map(parseI32);
    const invalid = parsed.find(result => !result.ok);
    setWorking(true);
    const result = invalid ?? await kernel.run(...parsed.map(result => result.value));
    if (owner.current === kernel) {
      setAnswer({ ...result, sequence: ++sequence.current, handlerMs: performance.now() - start });
      setWorking(false);
    }
  }

  const backend = ready?.backend === 'webassembly' ? 'WebAssembly' : 'JavaScript';
  const status = !enabled ? 'Closed' : !ready ? 'Starting…' : ready.ok
    ? ready.fallback ? 'JavaScript fallback · WebAssembly unavailable' : backend + ' ready'
    : errors[ready.code];

  return h('main', null,
    h('header', null, h('h1', null, 'Score calculator'),
      h('p', null, 'Add a score and bonus using signed 32-bit arithmetic.')),
    h('section', { className: 'panel' },
      h('div', { className: 'controls' },
        h('label', null, 'Kernel',
          h('select', { value: preferred, onChange(event) { clear(); setPreferred(event.target.value); } },
            h('option', { value: 'javascript' }, 'JavaScript'),
            h('option', { value: 'webassembly' }, 'WebAssembly'))),
        h('button', { type: 'button', className: 'secondary',
          onClick() {
            clear();
            setEnabled(!enabled);
          } }, enabled ? 'Close kernel' : 'Restart kernel')),
      h('p', {
        id: 'status', role: 'status', 'data-backend': ready?.backend, 'data-code': ready?.code,
        'data-ready-ms': ready?.readyMs, 'data-module-ms': ready?.moduleMs,
        'data-instantiate-ms': ready?.instantiateMs, 'data-download-ms': ready?.downloadMs,
        'data-module-transfer-ms': ready?.moduleTransferMs, 'data-module-transfer-bytes': ready?.moduleTransferBytes,
        'data-fallback': ready?.fallback,
      }, status),
      h('form', { onSubmit: calculate },
        h('div', { className: 'inputs' },
          ['Score', 'Bonus'].map((label, index) => h('label', { key: label }, label,
            h('input', { value: values[index], inputMode: 'numeric', spellCheck: false,
              onChange(event) { setValues(values.map((value, i) => i === index ? event.target.value : value)); } })))),
        h('button', { type: 'submit', disabled: !enabled || !ready?.ok || working }, 'Calculate')),
      h('output', {
        id: 'answer', role: 'status', 'data-sequence': answer?.sequence, 'data-code': answer?.code,
        'data-compute-ms': answer?.computeMs, 'data-handler-ms': answer?.handlerMs,
      }, answer ? answer.ok ? String(answer.value) : errors[answer.code] : '—')));
}

createRoot(document.querySelector('#app')).render(h(Calculator));
