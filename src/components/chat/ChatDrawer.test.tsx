import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatDrawer } from './ChatDrawer';
import { useChatStore } from '../../store/chatStore';

vi.mock('../mobile/useKeyboardInset', () => ({ useKeyboardInset: () => 0 }));

describe('AI model proposal preview', () => {
  beforeEach(() => {
    HTMLElement.prototype.scrollIntoView = vi.fn();
    useChatStore.setState({
      isOpen: true,
      isLoading: false,
      messages: [{ role: 'assistant', content: 'I prepared the change.' }],
      proposalError: null,
      attachViewport: true,
      requestEstimate: { approximateTokens: 1_250, imageCount: 4, trimmedMessages: 2 },
      pendingProposal: {
        tree: null,
        baseHash: 'null',
        summary: ['Update Box', 'Add a child to Union'],
        affectedNodeIds: ['box', 'union'],
      },
    });
  });

  it('shows the affected changes and lets the user discard them', () => {
    render(<ChatDrawer />);

    expect(screen.getByText('Review proposed model changes')).toBeInTheDocument();
    expect(screen.getByText('Update Box')).toBeInTheDocument();
    expect(screen.getByText('2 affected nodes')).toBeInTheDocument();
    expect(screen.getByText(/1,250 tokens · 4 images/)).toBeInTheDocument();
    const attachment = screen.getByRole('checkbox', { name: 'Attach viewport images' });
    fireEvent.click(attachment);
    expect(useChatStore.getState().attachViewport).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(useChatStore.getState().pendingProposal).toBeNull();
  });

  it('keeps user input literal and hides model data even in older conversations', () => {
    const literal = '{"width":12}';
    useChatStore.setState({
      pendingProposal: null,
      messages: [
        { role: 'user', content: literal },
        { role: 'assistant', content: '{"kind":"sphere","params":{"radius":4}}' },
        { role: 'assistant', content: 'Resize it.\n```json\n{"action":"modify","changes":[]}\n```', actionError: 'Invalid size' },
        { role: 'assistant', content: '{"action":"replace","tree":', parseFailed: true },
      ],
    });
    const { container } = render(<ChatDrawer />);
    expect(screen.getByText(literal)).toBeVisible();
    expect(screen.getByText('Proposed a model change.')).toBeVisible();
    expect(screen.getByText('Resize it.')).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid size');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
    expect(container.textContent).not.toMatch(/"action"|"radius"|```/);
  });

  it('keeps a stale proposal open with one warning and a way to retry', () => {
    useChatStore.setState({ messages: [
      { role: 'user', content: 'Resize the plate' },
      { role: 'assistant', content: 'I proposed a wider plate.' },
    ] });
    render(<ChatDrawer />);
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(screen.getByRole('alert')).toHaveTextContent('model changed');
    expect(screen.getByText('Review proposed model changes')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('removes the old padded caption without stripping user-authored attachment text', () => {
    const caption = '[Attached: Model bounding box: 40.8 x 25.9 x 19.6 mm (W x H x D). 4 views attached: current viewport, front, right, top.]';
    useChatStore.setState({
      pendingProposal: null,
      messages: [
        { role: 'user', content: caption + '\n\nMake it wider' },
        { role: 'assistant', content: 'By how much?' },
        { role: 'user', content: '[Attached: notes]\n\nBy 3 mm' },
      ],
    });
    const { container } = render(<ChatDrawer />);
    expect(screen.getByText('Make it wider')).toBeVisible();
    expect(container.textContent).not.toContain('40.8');
    expect(container.textContent).toContain('[Attached: notes]');
  });
});
