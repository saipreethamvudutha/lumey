/** What a project may define as a custom field, and what a card may store in one. */
import './../test/prismaMock';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CustomFieldType } from '@prisma/client';
import { prismaMock } from '../test/prismaMock';

const { logActivitySpy } = vi.hoisted(() => ({ logActivitySpy: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./activity.service', () => ({ __esModule: true, logActivity: logActivitySpy }));

import { createDefinition, deleteDefinition, reorderDefinitions, updateDefinition, validateValuesForProject } from './customField.service';

const fields = prismaMock.customFieldDefinition;
const { TEXT, NUMBER, SELECT, DATE, URL: LINK, BADGE } = CustomFieldType;

beforeEach(() => {
  logActivitySpy.mockClear();
  (prismaMock.$transaction as any).mockImplementation(async (work: any) => (typeof work === 'function' ? work(prismaMock) : Promise.all(work)));
  fields.count.mockResolvedValue(0);
  fields.aggregate.mockResolvedValue({ _max: { order: null } } as any);
  fields.create.mockImplementation((async (a: any) => ({ id: 'f1', ...a.data })) as any);
  fields.update.mockImplementation((async (a: any) => ({ id: a.where.id, name: 'Kept', key: 'kept', ...a.data })) as any);
});

const create = (over: object) => createDefinition('p1', { name: 'Field', key: 'field', fieldType: TEXT, ...over }, 'u1');
const options = (n: number) => Array.from({ length: n }, (_, i) => ({ value: `v${i}`, label: `L${i}` }));

describe('defining a field', () => {
  it('stores trimmed names after the last field, and logs who did it', async () => {
    fields.aggregate.mockResolvedValue({ _max: { order: 4 } } as any);
    await expect(create({ name: ' CVE ', key: ' cve_id ', hint: ' the number ' })).resolves.toMatchObject({ name: 'CVE', key: 'cve_id', hint: 'the number', order: 5, required: false, config: {} });
    expect(logActivitySpy).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', action: 'created_custom_field' }), prismaMock);
  });

  it.each([
    [{ name: '  ' }, /name is required/],
    [{ name: 'x'.repeat(81) }, /exceeds 80/],
    [{ key: 'Upper' }, /lowercase letter/],
    [{ key: '__proto__' }, /lowercase letter/],
    [{ key: '' }, /lowercase letter/],
    [{ config: [] }, /must be an object/],
    [{ config: { multiline: 'yes' } }, /multiline/],
    [{ config: { maxLength: 0 } }, /1–5000/],
    [{ config: { maxLength: 5001 } }, /1–5000/],
    [{ fieldType: NUMBER, config: { min: '1' } }, /min must be a finite number/],
    [{ fieldType: NUMBER, config: { step: Infinity } }, /step must be a finite number/],
    [{ fieldType: NUMBER, config: { min: 5, max: 1 } }, /min cannot exceed max/],
    [{ fieldType: SELECT, config: {} }, /at least one option/],
    [{ fieldType: SELECT, config: { options: options(51) } }, /capped at 50/],
    [{ fieldType: SELECT, config: { options: ['a'] } }, /expected an object/],
    [{ fieldType: SELECT, config: { options: [{ value: 'a' }] } }, /value and label are required/],
    [{ fieldType: SELECT, config: { options: [{ value: 'a', label: 'x'.repeat(81) }] } }, /exceed 80/],
    [{ fieldType: SELECT, config: { options: [{ value: 'a', label: 'A' }, { value: ' a ', label: 'B' }] } }, /duplicate value "a"/],
    [{ fieldType: SELECT, config: { options: options(1), multi: 1 } }, /multi must be a boolean/],
  ])('refuses %j', async (over, why) => {
    await expect(create(over)).rejects.toThrow(why);
    expect(fields.create).not.toHaveBeenCalled();
  });

  it.each([
    [TEXT, { multiline: true, maxLength: 20, other: 1 }, { multiline: true, maxLength: 20 }],
    [NUMBER, { min: 0, max: 9, step: 0.5 }, { min: 0, max: 9, step: 0.5 }],
    [SELECT, { options: [{ value: ' a ', label: ' A ', color: '#00ff00' }, { value: 'b', label: 'B', color: 'red;x' }], multi: true }, { options: [{ value: 'a', label: 'A', color: '#00ff00' }, { value: 'b', label: 'B' }], multi: true }],
    [DATE, { anything: 1 }, {}],
    [LINK, { anything: 1 }, {}],
    [BADGE, { trueLabel: 'x'.repeat(50), falseLabel: 0, color: '#123456' }, { trueLabel: 'x'.repeat(40), falseLabel: '0', color: '#123456' }],
    [BADGE, { color: 'url(x)' }, {}],
  ])('keeps only the settings a %s field knows', async (fieldType, config, kept) => {
    expect((await create({ fieldType, config })).config).toEqual(kept);
  });

  it('stops at 30 fields, and names a key that is taken', async () => {
    fields.count.mockResolvedValueOnce(30);
    await expect(create({})).rejects.toThrow(/at most 30/);
    fields.create.mockRejectedValueOnce({ code: 'P2002' });
    await expect(create({})).rejects.toThrow(/"field" is already used/);
    fields.create.mockRejectedValueOnce(new Error('database down'));
    await expect(create({})).rejects.toThrow('database down');
  });
});

describe('changing a field', () => {
  const update = (data: object) => updateDefinition('f1', data, 'u1');
  beforeEach(() => fields.findUnique.mockResolvedValue({ id: 'f1', projectId: 'p1', key: 'cve', name: 'CVE', fieldType: TEXT } as any));

  it('refuses another type once a card has a value, so nothing is lost', async () => {
    prismaMock.task.findFirst.mockResolvedValue({ id: 't', customFields: { cve: 'CVE-1' } } as any);
    await expect(update({ fieldType: NUMBER })).rejects.toThrow(/Cannot change field type/);
    expect(fields.update).not.toHaveBeenCalled();
  });

  it('allows it while no card has one, and checks the settings against the new type', async () => {
    prismaMock.task.findFirst.mockResolvedValue({ id: 't', customFields: { other: 1 } } as any);
    await expect(update({ fieldType: NUMBER, config: { min: 3 }, required: true, hint: ' ' })).resolves.toMatchObject({ fieldType: NUMBER, config: { min: 3 }, required: true, hint: null });
    await expect(update({ fieldType: SELECT, config: { min: 3 } })).rejects.toThrow(/at least one option/);
  });

  it('checks a new name, and says when the field is gone', async () => {
    await expect(update({ name: ' New ' })).resolves.toMatchObject({ name: 'New' });
    await expect(update({ name: ' ' })).rejects.toThrow(/required/);
    await expect(update({ name: 'x'.repeat(81) })).rejects.toThrow(/exceeds 80/);
    fields.findUnique.mockResolvedValue(null);
    await expect(update({ name: 'x' })).rejects.toThrow(/not found/i);
    await expect(deleteDefinition('f1', 'u1')).rejects.toThrow(/not found/i);
  });

  it('removes the values from the cards together with the field', async () => {
    await deleteDefinition('f1', 'u1');
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1);
    expect((prismaMock.$executeRaw.mock.calls[0] as any[]).slice(1)).toEqual(['cve', 'p1', 'cve']); // sent as values, not as SQL
    expect(fields.delete).toHaveBeenCalledWith({ where: { id: 'f1' } });
  });

  it('reorders only with exactly the fields of this project', async () => {
    fields.findMany.mockResolvedValue([{ id: 'a' }, { id: 'b' }] as any);
    await expect(reorderDefinitions('p1', ['a'], 'u1')).rejects.toThrow(/exactly/);
    await expect(reorderDefinitions('p1', ['a', 'from-another-project'], 'u1')).rejects.toThrow(/exactly/);
    expect(fields.update).not.toHaveBeenCalled();
    await reorderDefinitions('p1', ['b', 'a'], 'u1');
    expect(fields.update.mock.calls.map(([c]) => [c.where.id, c.data.order])).toEqual([['b', 0], ['a', 1]]);
  });
});

describe('a value on a card', () => {
  const check = (fieldType: CustomFieldType, value: unknown, config: object | null = {}, required = false) => {
    fields.findMany.mockResolvedValue([{ key: 'f', name: 'F', fieldType, config, required }] as any);
    return validateValuesForProject('p1', { f: value });
  };
  const size = { options: [{ value: 's', label: 'S' }, { value: 'm', label: 'M' }] };

  it.each([
    [TEXT, 'hello', {}, 'hello'],
    [TEXT, '<b onclick="x()">hi</b>', { maxLength: 5 }, 'hi'],
    [NUMBER, '4.5', { min: 0, max: 5 }, 4.5],
    [SELECT, 's', size, 's'],
    [SELECT, ['m', 's', 'm'], { ...size, multi: true }, ['m', 's']],
    [DATE, '2026-02-03T10:00:00Z', {}, '2026-02-03'],
    [LINK, ' https://example.com/a ', {}, 'https://example.com/a'],
    [BADGE, false, {}, false],
  ])('%s takes %j', async (type, value, config, stored) => {
    expect(await check(type, value, config)).toEqual({ f: stored });
  });

  it.each([
    [TEXT, 5, null, /must be text/],
    [TEXT, 'x'.repeat(1001), null, /exceeds 1000/],
    [NUMBER, 'many', {}, /must be a number/],
    [NUMBER, true, {}, /must be a number/],
    [NUMBER, 1, { min: 2 }, /≥ 2/],
    [NUMBER, 3, { max: 2 }, /≤ 2/],
    [SELECT, 'xl', size, /invalid option/],
    [SELECT, 's', {}, /invalid option/],
    [SELECT, 's', { ...size, multi: true }, /must be an array/],
    [SELECT, ['s', 'xl'], { ...size, multi: true }, /invalid option "xl"/],
    [DATE, 5, {}, /date string/],
    [DATE, 'tomorrow', {}, /YYYY-MM-DD/],
    [LINK, 5, {}, /must be a URL/],
    [LINK, 'javascript:alert(1)', {}, /http\(s\)/],
    [LINK, 'not a link', {}, /http\(s\)/],
    [LINK, `https://example.com/${'x'.repeat(2000)}`, {}, /exceeds 2000/],
    [BADGE, 'true', {}, /true\/false/],
  ])('%s refuses %j', async (type, value, config, why) => {
    await expect(check(type, value, config)).rejects.toThrow(why);
  });

  it('leaves out what is empty, unless the field is required', async () => {
    for (const empty of ['', null, undefined]) {
      expect(await check(TEXT, empty)).toEqual({});
      await expect(check(TEXT, empty, {}, true)).rejects.toThrow(/"F" is required/);
    }
  });

  it('refuses fields the project does not have', async () => {
    expect(await validateValuesForProject('p1', null)).toEqual({});
    await expect(validateValuesForProject('p1', [])).rejects.toThrow(/must be an object/);
    fields.findMany.mockResolvedValue([]);
    await expect(validateValuesForProject('p1', { ghost: 1 })).rejects.toThrow(/Unknown custom field "ghost"/);
  });
});
