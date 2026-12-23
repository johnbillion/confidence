import './dom.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact/pure';
import { Markdown } from '../src/app/ui/markdown.tsx';

test('each code block copies only its own code and reports clipboard failure', async () => {
  const copied: string[] = [];
  const old = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (s: string) => { copied.push(s); } } });
  try {
    render(<Markdown text={'```ts\nconst a = 1;\n  keepIndent();\n```\n\n~~~sh\necho hello\n~~~'} />);
    const buttons = screen.getAllByRole('button', { name: 'Copy code' });
    fireEvent.click(buttons[0]!);
    await waitFor(() => assert.deepEqual(copied, ['const a = 1;\n  keepIndent();']));
    fireEvent.click(buttons[1]!);
    await waitFor(() => assert.equal(copied[1], 'echo hello'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied'); } } });
    fireEvent.click(buttons[0]!);
    await waitFor(() => screen.getByText('Could not copy'));
  } finally {
    cleanup();
    if (old) Object.defineProperty(navigator, 'clipboard', old);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
});

test('maximising a table opens only that table in a dismissible modal', async () => {
  try {
    render(<Markdown text={'Name | Status\n--- | ---\nFirst | **Ready**\n\nOther | Value\n--- | ---\nSecond | 2'} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Maximise table' })[1]!);
    const dialog = await screen.findByTestId('expanded-table');
    assert.ok(dialog.hasAttribute('open'));
    assert.ok(dialog.textContent?.includes('Second'));
    assert.ok(!dialog.textContent?.includes('First'));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => assert.equal(screen.queryAllByTestId('expanded-table').length, 0));
    fireEvent.click(screen.getAllByRole('button', { name: 'Maximise table' })[0]!);
    const reopened = await screen.findByTestId('expanded-table');
    fireEvent(reopened, new Event('cancel', { bubbles: false, cancelable: true }));
    await waitFor(() => assert.equal(screen.queryAllByTestId('expanded-table').length, 0));
    fireEvent.click(screen.getAllByRole('button', { name: 'Maximise table' })[0]!);
    const again = await screen.findByTestId('expanded-table');
    fireEvent.click(again.querySelector('td')!);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(screen.queryAllByTestId('expanded-table').length, 1);
    fireEvent.click(again);
    await waitFor(() => assert.equal(screen.queryAllByTestId('expanded-table').length, 0));
  } finally { cleanup(); }
});
