import { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useDialogFocus } from './useDialogFocus';

function Harness() {
  const [open, setOpen] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  useDialogFocus(surface, () => setOpen(false), open);
  return <>
    <button onClick={() => setOpen(true)}>Open</button>
    {open && (
      <div ref={surface} role="dialog" aria-modal="true">
        <button>First</button>
        <button>Last</button>
      </div>
    )}
  </>;
}

describe('useDialogFocus', () => {
  it('moves focus in, traps both tab directions, closes on Escape, and restores focus', () => {
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Open' });
    opener.focus();
    fireEvent.click(opener);

    const first = screen.getByRole('button', { name: 'First' });
    const last = screen.getByRole('button', { name: 'Last' });
    expect(first).toHaveFocus();

    last.focus();
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(first).toHaveFocus();

    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();

    fireEvent.keyDown(last, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });
});

it('routes Escape only to the topmost dialog', () => {
  function NestedDialogs() {
    const [confirming, setConfirming] = useState(false);
    const [open, setOpen] = useState(true);
    const shell = useRef<HTMLDivElement>(null);
    const confirm = useRef<HTMLDivElement>(null);
    useDialogFocus(shell, () => setOpen(false), open);
    useDialogFocus(confirm, () => setConfirming(false), confirming);
    return open && <div ref={shell} role="dialog">
      <button onClick={() => setConfirming(true)}>Replace</button>
      {confirming && <div ref={confirm} role="alertdialog"><button>Discard</button></div>}
    </div>;
  }
  render(<NestedDialogs />);
  const replace = screen.getByText('Replace');
  fireEvent.click(replace);
  const discard = screen.getByText('Discard');
  expect(discard).toHaveFocus();
  fireEvent.keyDown(discard, { key: 'Escape' });
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  expect(replace).toHaveFocus();
  fireEvent.keyDown(replace, { key: 'Escape' });
  expect(screen.queryByText('Replace')).not.toBeInTheDocument();
});
