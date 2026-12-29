import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Field, Input, Select, Textarea } from './Input';

describe('Field', () => {
  it('names its control for screen readers', () => {
    render(<>
      <Field label="Name" required><Input /></Field>
      <Field label="Notes"><Textarea /></Field>
      <Field label="Kind"><Select><option>a</option></Select></Field>
      <Field label="Search" icon={<i />}><Input /></Field>
    </>);
    expect(screen.getByLabelText(/Name/).tagName).toBe('INPUT');
    expect(screen.getByLabelText('Notes').tagName).toBe('TEXTAREA');
    expect(screen.getByLabelText('Kind').tagName).toBe('SELECT');
    expect(screen.getByLabelText('Search').tagName).toBe('INPUT');
  });

  it('keeps an id the control already has, and reads the error out with it', () => {
    render(<Field label="Email" error="Not an address"><Input id="mine" /></Field>);
    expect(screen.getByLabelText('Email').id).toBe('mine');
    expect(screen.getByLabelText('Email')).toHaveAccessibleDescription('Not an address');
  });
});
