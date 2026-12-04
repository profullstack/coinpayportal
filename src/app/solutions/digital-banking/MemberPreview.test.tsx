// @vitest-environment jsdom
import { render, screen, fireEvent } from '@testing-library/react';
import { expect, it } from 'vitest';
import { MemberPreview } from './MemberPreview';

it('switches brand, positions, activity and JSON link together', () => {
  render(<MemberPreview />);
  expect(screen.getByText('Cedar Valley Demo CU')).toBeInTheDocument();
  expect(screen.getByText('1840.25 USD')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Crypto holder' }));
  expect(screen.getByRole('button', { name: 'Crypto holder' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByText('Everyday checking')).not.toBeInTheDocument();
  expect(screen.getByText('Juniper Demo Treasury')).toBeInTheDocument();
  expect(screen.getByText('845.250000 USDC')).toBeInTheDocument();
  expect(screen.getByText('Invoice receipt')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /as JSON/ })).toHaveAttribute('href','/api/demo/digital-banking/crypto');
});
