/**
 * Pure ACP v1 form-elicitation parser, validator, encoder, and raw question
 * tool-call normalizer shared by the transport, session bridge, and Host routes.
 *
 * Preserves exact ACP wire values separately from stripped display labels so
 * `(Recommended)` markers never corrupt `CreateElicitationResponse.content`.
 *
 * @module @miorin/dsh-acp-agents/elicitation
 */

import { isRecord } from './acp-core.js'
import type {
  AcpBooleanQuestionItem,
  AcpNumberQuestionItem,
  AcpQuestionAnswerItem,
  AcpQuestionItem,
  AcpQuestionOption,
  AcpSelectQuestionItem,
  AcpTextQuestionItem,
} from './session-protocol.js'

/** Wire value types allowed in ACP `ElicitationAcceptAction.content`. */
export type AcpElicitationContentValue = string | number | boolean | readonly string[]

/** Standard ACP v1 `elicitation/create` response payload. */
export type AcpElicitationResponse =
  | { readonly action: 'accept'; readonly content?: Readonly<Record<string, AcpElicitationContentValue>> }
  | { readonly action: 'decline' }
  | { readonly action: 'cancel' }

/** Question entry shaped to match DSH's logged `ask_user_question` tool arguments. */
export interface DshLoggedQuestion {
  readonly id: string
  readonly question: string
  readonly header?: string
  readonly detail?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multi_select?: boolean
}

/** Answer entry shaped to match DSH's logged `ask_user_question` tool result. */
export interface DshLoggedAnswer {
  readonly id: string
  readonly selected: readonly string[]
  readonly custom?: string
}

interface ParsedChoice {
  readonly value: string
  readonly wireValue: string
  readonly displayLabel: string
  readonly description?: string
  readonly recommended: boolean
}

type ElicitationFieldSpec =
  | { readonly kind: 'empty-confirm'; readonly item: AcpBooleanQuestionItem }
  | {
      readonly kind: 'select'
      readonly propertyKey: string
      readonly item: AcpSelectQuestionItem
      readonly choicesByValue: ReadonlyMap<string, ParsedChoice>
      readonly allowCustomDirectly: boolean
      readonly companionKey?: string
      readonly otherSentinelWireValue?: string
    }
  | { readonly kind: 'boolean'; readonly propertyKey: string; readonly item: AcpBooleanQuestionItem }
  | { readonly kind: 'text'; readonly propertyKey: string; readonly item: AcpTextQuestionItem }
  | { readonly kind: 'number'; readonly propertyKey: string; readonly item: AcpNumberQuestionItem }

/** Parsed ACP form-elicitation request ready for Host storage and round-trip encoding. */
export interface ParsedFormElicitation {
  readonly title: string
  readonly message?: string
  readonly toolCallId?: string
  readonly questions: readonly AcpQuestionItem[]
  readonly dshQuestions: readonly DshLoggedQuestion[]
  readonly fields: readonly ElicitationFieldSpec[]
}

export type ParseFormElicitationResult =
  | { readonly ok: true; readonly value: ParsedFormElicitation }
  | { readonly ok: false; readonly reason: 'unsupported-mode' | 'unsupported-property' | 'bad-schema'; readonly message: string }

export type EncodeElicitationResult =
  | { readonly ok: true; readonly response: AcpElicitationResponse; readonly dshAnswers: readonly DshLoggedAnswer[] }
  | { readonly ok: false; readonly message: string }

const LEADING_REC_RE = /^\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*/i
const TRAILING_REC_RE = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i
const OTHER_SENTINEL_RE = /^(?:__other__|_other|other|其他|其它)$/i
const STANDALONE_COMPANION_KEYS = new Set(['other', '_other', 'custom', 'customAnswer'])
const QUESTION_TOOL_TITLE_RE = /(?:^|\b|_)(?:ask_question|ask_user_question|AskUserQuestion|request_user_input|question)(?:\b|_|$)/i
const SUMMARY_TITLE_LIMIT = 120

/**
 * Strip leading or trailing `(Recommended)` / `（推荐）` markers from an option label.
 * Falls back to the trimmed original text so the returned label is never empty.
 */
export function stripRecommendationMarker(raw: string): { readonly label: string; readonly recommended: boolean } {
  const trimmed = raw.trim()
  if (trimmed === '') return { label: raw, recommended: false }
  const hadMarker = LEADING_REC_RE.test(trimmed) || TRAILING_REC_RE.test(trimmed)
  if (!hadMarker) return { label: trimmed, recommended: false }
  const stripped = trimmed.replace(LEADING_REC_RE, '').replace(TRAILING_REC_RE, '').trim()
  return { label: stripped !== '' ? stripped : trimmed, recommended: true }
}

/**
 * Canonicalize an option label for DSH's logged `ask_user_question` schema,
 * appending ` (Recommended)` when marked so native renderers recognize it.
 */
export function toCanonicalDshOptionLabel(label: string, recommended: boolean): string {
  const trimmed = label.trim()
  if (!recommended || TRAILING_REC_RE.test(trimmed)) return trimmed
  return `${trimmed} (Recommended)`
}

function codePointLength(text: string): number {
  let count = 0
  for (const _ of text) count += 1
  return count
}

function toSingleLineTitle(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= SUMMARY_TITLE_LIMIT) return collapsed
  let cut = SUMMARY_TITLE_LIMIT
  if (cut > 0 && /[\uD800-\uDBFF]/u.test(collapsed[cut - 1] ?? '')) cut -= 1
  return `${collapsed.slice(0, cut)}…`
}

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

const nonNegativeInteger = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

const hasChoiceArrays = (obj: Record<string, unknown>): boolean =>
  Array.isArray(obj.enum) || Array.isArray(obj.oneOf) || Array.isArray(obj.anyOf)

const isPlainStringSchema = (prop: Record<string, unknown>): boolean =>
  prop.type === 'string' && !hasChoiceArrays(prop)

const isChoiceSchema = (prop: Record<string, unknown>): boolean =>
  (prop.type === 'string' && hasChoiceArrays(prop))
  || (prop.type === 'array' && isRecord(prop.items) && hasChoiceArrays(prop.items))

const isOtherSentinel = (wireValue: string, displayLabel: string): boolean =>
  OTHER_SENTINEL_RE.test(wireValue.trim()) || OTHER_SENTINEL_RE.test(displayLabel.trim())

function uniqueOptionValue(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base)
    return base
  }
  let suffix = 2
  while (used.has(`${base}#${String(suffix)}`)) suffix += 1
  const next = `${base}#${String(suffix)}`
  used.add(next)
  return next
}

function extractChoices(source: Record<string, unknown>): {
  readonly choices: ParsedChoice[]
  readonly allowCustomDirectly: boolean
} {
  const choices: ParsedChoice[] = []
  const usedValues = new Set<string>()
  let allowCustomDirectly = false

  const pushString = (wireValue: string, rawLabel = wireValue, description?: string): void => {
    const { label, recommended } = stripRecommendationMarker(rawLabel)
    choices.push({
      value: uniqueOptionValue(wireValue, usedValues),
      wireValue,
      displayLabel: label,
      ...description === undefined ? {} : { description },
      recommended,
    })
  }

  const union = Array.isArray(source.oneOf)
    ? source.oneOf
    : (Array.isArray(source.anyOf) ? source.anyOf : undefined)
  if (union !== undefined) {
    for (const branch of union) {
      if (!isRecord(branch)) continue
      if (typeof branch.const === 'string') {
        pushString(branch.const, nonEmptyString(branch.title) ?? branch.const, nonEmptyString(branch.description))
      } else if (Array.isArray(branch.enum)) {
        for (const entry of branch.enum) {
          if (typeof entry === 'string') pushString(entry)
        }
      } else if (branch.type === 'string' && branch.const === undefined && branch.enum === undefined) {
        allowCustomDirectly = true
      }
    }
  } else if (Array.isArray(source.enum)) {
    for (const entry of source.enum) {
      if (typeof entry === 'string') pushString(entry)
    }
  }
  return { choices, allowCustomDirectly }
}

function deriveQuestionText(
  propertyKey: string,
  prop: Record<string, unknown>,
  options: { readonly singleProperty: boolean; readonly message: string; readonly schemaTitle: string | undefined },
): { readonly question: string; readonly header?: string; readonly detail?: string } {
  const title = nonEmptyString(prop.title)
  const description = nonEmptyString(prop.description)
  if (title !== undefined && description !== undefined) {
    const looksLikeHeader = !title.includes('\n')
      && codePointLength(title) <= 24
      && !/[?？]$/.test(title)
      && (codePointLength(description) > codePointLength(title) || /[?？]$/.test(description))
    return looksLikeHeader ? { header: title, question: description } : { question: title, detail: description }
  }
  const single = title ?? description
  const question = single ?? (options.singleProperty && options.message !== '' ? options.message : propertyKey)
  const header = options.singleProperty && options.schemaTitle !== undefined && options.schemaTitle !== question
    ? options.schemaTitle
    : undefined
  return { question, ...header === undefined ? {} : { header } }
}

const toProtocolOptions = (choices: readonly ParsedChoice[]): readonly AcpQuestionOption[] =>
  choices.map(choice => ({
    value: choice.value,
    label: choice.displayLabel,
    ...choice.description === undefined ? {} : { description: choice.description },
    ...choice.recommended ? { recommended: true } : {},
  }))

function toDshLoggedQuestion(item: AcpQuestionItem): DshLoggedQuestion {
  const base = {
    id: item.id,
    question: item.question,
    ...item.header === undefined ? {} : { header: item.header },
    ...item.detail === undefined ? {} : { detail: item.detail },
  }
  switch (item.kind) {
    case 'select': {
      const options = item.options.map(option => ({
        label: toCanonicalDshOptionLabel(option.label, option.recommended === true),
        ...option.description === undefined ? {} : { description: option.description },
      }))
      return {
        ...base,
        ...options.length > 0 ? { options } : {},
        ...item.multiSelect ? { multi_select: true } : {},
      }
    }
    case 'boolean':
      return { ...base, options: [{ label: 'Yes' }, { label: 'No' }] }
    case 'text':
    case 'number':
      return base
  }
}

function buildCompanionPairs(
  entries: readonly (readonly [string, Record<string, unknown>])[],
): { readonly pairedByChoice: Map<string, string>; readonly consumed: Set<string> } {
  const choiceKeys = entries.filter(([, prop]) => isChoiceSchema(prop)).map(([key]) => key)
  const choiceKeySet = new Set(choiceKeys)
  const plainStringEntries = entries.filter(([, prop]) => isPlainStringSchema(prop))
  const pairedByChoice = new Map<string, string>()
  const consumed = new Set<string>()

  // Pass 1: explicit customAnswerFor metadata.
  for (const [key, prop] of plainStringEntries) {
    const metaTarget = isRecord(prop._meta) && typeof prop._meta.customAnswerFor === 'string'
      ? prop._meta.customAnswerFor
      : undefined
    const target = metaTarget ?? (typeof prop.customAnswerFor === 'string' ? prop.customAnswerFor : undefined)
    if (target !== undefined && choiceKeySet.has(target) && !pairedByChoice.has(target)) {
      pairedByChoice.set(target, key)
      consumed.add(key)
    }
  }

  // Pass 2: conventional suffix naming (<K>_other, <K>_custom, <K>Other, <K>Custom).
  for (const [key] of plainStringEntries) {
    if (consumed.has(key)) continue
    for (const choiceKey of choiceKeys) {
      if (pairedByChoice.has(choiceKey)) continue
      if (
        key === `${choiceKey}_other`
        || key === `${choiceKey}_custom`
        || key === `${choiceKey}Other`
        || key === `${choiceKey}Custom`
      ) {
        pairedByChoice.set(choiceKey, key)
        consumed.add(key)
        break
      }
    }
  }

  // Pass 3: single choice property paired with a single standalone custom/other property.
  if (choiceKeys.length === 1 && plainStringEntries.length === 1) {
    const onlyChoice = choiceKeys[0]!
    const onlyPlain = plainStringEntries[0]![0]
    if (!pairedByChoice.has(onlyChoice) && !consumed.has(onlyPlain) && STANDALONE_COMPANION_KEYS.has(onlyPlain)) {
      pairedByChoice.set(onlyChoice, onlyPlain)
      consumed.add(onlyPlain)
    }
  }

  return { pairedByChoice, consumed }
}

function parseSelectField(
  key: string,
  prop: Record<string, unknown>,
  source: Record<string, unknown>,
  multiSelect: boolean,
  isRequired: boolean,
  textMeta: { readonly question: string; readonly header?: string; readonly detail?: string },
  companionKey: string | undefined,
): ElicitationFieldSpec | undefined {
  const extracted = extractChoices(source)
  let choices = extracted.choices
  let otherSentinelWireValue: string | undefined
  if (companionKey !== undefined) {
    const sentinel = choices.find(choice => isOtherSentinel(choice.wireValue, choice.displayLabel))
    if (sentinel !== undefined) {
      otherSentinelWireValue = sentinel.wireValue
      choices = choices.filter(choice => choice !== sentinel)
    }
  }
  if (choices.length === 0 && !extracted.allowCustomDirectly && companionKey === undefined) {
    return undefined
  }
  const allowCustom = companionKey !== undefined || extracted.allowCustomDirectly
  const defaultSelected = multiSelect
    ? (Array.isArray(prop.default)
        ? prop.default.flatMap(entry => {
            if (typeof entry !== 'string') return []
            const match = choices.find(choice => choice.wireValue === entry)
            return match === undefined ? [] : [match.value]
          })
        : [])
    : (typeof prop.default === 'string'
        ? (() => {
            const match = choices.find(choice => choice.wireValue === prop.default)
            return match === undefined ? [] : [match.value]
          })()
        : [])
  const minItems = multiSelect ? nonNegativeInteger(prop.minItems) : undefined
  const maxItems = multiSelect ? nonNegativeInteger(prop.maxItems) : undefined
  const item: AcpSelectQuestionItem = {
    kind: 'select',
    id: key,
    ...textMeta,
    required: isRequired,
    options: toProtocolOptions(choices),
    multiSelect,
    allowCustom,
    ...defaultSelected.length > 0 ? { defaultSelected } : {},
    ...minItems === undefined ? {} : { minItems },
    ...maxItems === undefined ? {} : { maxItems },
  }
  return {
    kind: 'select',
    propertyKey: key,
    item,
    choicesByValue: new Map(choices.map(choice => [choice.value, choice])),
    allowCustomDirectly: extracted.allowCustomDirectly,
    ...companionKey === undefined ? {} : { companionKey },
    ...otherSentinelWireValue === undefined ? {} : { otherSentinelWireValue },
  }
}

/**
 * Parse an ACP v1 `elicitation/create` params object into a normalized form
 * model suitable for UI rendering, DSH transcript logging, and wire encoding.
 */
export function parseFormElicitationRequest(params: Record<string, unknown>): ParseFormElicitationResult {
  if (params.mode !== undefined && params.mode !== 'form') {
    return { ok: false, reason: 'unsupported-mode', message: `unsupported elicitation mode "${String(params.mode)}"` }
  }
  if (!isRecord(params.requestedSchema)) {
    return { ok: false, reason: 'bad-schema', message: 'elicitation requestedSchema must be an object' }
  }
  const schema = params.requestedSchema
  if ((schema.type !== undefined && schema.type !== 'object')
    || (schema.properties !== undefined && !isRecord(schema.properties))) {
    return { ok: false, reason: 'bad-schema', message: 'elicitation requestedSchema must be an object schema' }
  }

  const message = typeof params.message === 'string' ? params.message.trim() : ''
  const toolCallId = nonEmptyString(params.toolCallId) ?? nonEmptyString(params.tool_call_id)
  const schemaTitle = nonEmptyString(schema.title)
  const schemaDescription = nonEmptyString(schema.description)
  const required = new Set<string>(
    Array.isArray(schema.required)
      ? schema.required.filter((entry): entry is string => typeof entry === 'string')
      : [],
  )

  const rawEntries: [string, Record<string, unknown>][] = []
  if (isRecord(schema.properties)) {
    for (const [key, prop] of Object.entries(schema.properties)) {
      if (!isRecord(prop)) {
        return { ok: false, reason: 'bad-schema', message: `elicitation property "${key}" must be an object` }
      }
      rawEntries.push([key, prop])
    }
  }
  const { pairedByChoice, consumed } = buildCompanionPairs(rawEntries)
  const visibleEntries = rawEntries.filter(([key]) => !consumed.has(key))
  const singleProperty = visibleEntries.length === 1
  const fields: ElicitationFieldSpec[] = []

  for (const [key, prop] of visibleEntries) {
    if (!isRecord(prop) || typeof prop.type !== 'string' || prop.type.trim() === '' || prop.type === 'object') {
      return { ok: false, reason: 'bad-schema', message: `invalid schema for elicitation property "${key}"` }
    }
    if (prop.type === 'array' && !isRecord(prop.items)) {
      return { ok: false, reason: 'bad-schema', message: `array elicitation property "${key}" requires an items object` }
    }
    const isRequired = required.has(key)
    const textMeta = deriveQuestionText(key, prop, { singleProperty, message, schemaTitle })

    if (prop.type === 'string' && hasChoiceArrays(prop)) {
      const spec = parseSelectField(key, prop, prop, false, isRequired, textMeta, pairedByChoice.get(key))
      if (spec === undefined) {
        return { ok: false, reason: 'unsupported-property', message: `elicitation property "${key}" has no supported choices` }
      }
      fields.push(spec)
    } else if (prop.type === 'array' && isRecord(prop.items)) {
      if (!hasChoiceArrays(prop.items)) {
        return { ok: false, reason: 'unsupported-property', message: `unsupported array items schema for elicitation property "${key}"` }
      }
      const spec = parseSelectField(key, prop, prop.items, true, isRequired, textMeta, pairedByChoice.get(key))
      if (spec === undefined) {
        return { ok: false, reason: 'unsupported-property', message: `elicitation property "${key}" has no supported choices` }
      }
      fields.push(spec)
    } else if (prop.type === 'boolean') {
      const defaultValue = typeof prop.default === 'boolean' ? prop.default : undefined
      fields.push({
        kind: 'boolean',
        propertyKey: key,
        item: {
          kind: 'boolean',
          id: key,
          ...textMeta,
          required: isRequired,
          ...defaultValue === undefined ? {} : { defaultValue },
        },
      })
    } else if (prop.type === 'string') {
      const minLength = nonNegativeInteger(prop.minLength)
      const maxLength = nonNegativeInteger(prop.maxLength)
      const pattern = typeof prop.pattern === 'string' && prop.pattern !== '' ? prop.pattern : undefined
      const defaultValue = typeof prop.default === 'string' && prop.default !== '' ? prop.default : undefined
      fields.push({
        kind: 'text',
        propertyKey: key,
        item: {
          kind: 'text',
          id: key,
          ...textMeta,
          required: isRequired,
          ...defaultValue === undefined ? {} : { defaultValue },
          ...minLength === undefined ? {} : { minLength },
          ...maxLength === undefined ? {} : { maxLength },
          ...pattern === undefined ? {} : { pattern },
        },
      })
    } else if (prop.type === 'number' || prop.type === 'integer') {
      const minimum = finiteNumber(prop.minimum)
      const maximum = finiteNumber(prop.maximum)
      const defaultValue = typeof prop.default === 'number' && Number.isFinite(prop.default)
        ? String(prop.default)
        : undefined
      fields.push({
        kind: 'number',
        propertyKey: key,
        item: {
          kind: 'number',
          id: key,
          ...textMeta,
          required: isRequired,
          integer: prop.type === 'integer',
          ...defaultValue === undefined ? {} : { defaultValue },
          ...minimum === undefined ? {} : { minimum },
          ...maximum === undefined ? {} : { maximum },
        },
      })
    } else {
      return { ok: false, reason: 'unsupported-property', message: `unsupported elicitation property type "${prop.type}" for "${key}"` }
    }
  }

  if (fields.length === 0) {
    if (rawEntries.length > 0) {
      return { ok: false, reason: 'unsupported-property', message: 'elicitation schema contains no supported fields' }
    }
    const confirmQuestion = message !== '' ? message : (schemaDescription ?? schemaTitle ?? 'Confirm')
    fields.push({
      kind: 'empty-confirm',
      item: {
        kind: 'boolean',
        id: 'confirm',
        question: confirmQuestion,
        ...schemaTitle !== undefined && schemaTitle !== confirmQuestion ? { header: schemaTitle } : {},
        required: true,
      },
    })
  }

  const questions = fields.map(field => field.item)
  const dshQuestions = questions.map(toDshLoggedQuestion)
  const title = toSingleLineTitle(questions[0]?.question || message || 'Question')
  return {
    ok: true,
    value: {
      title,
      ...message === '' ? {} : { message },
      ...toolCallId === undefined ? {} : { toolCallId },
      questions,
      dshQuestions,
      fields,
    },
  }
}

const MAX_PEER_REGEX_LENGTH = 256
const MAX_PEER_QUANTIFIER = 1_000

/**
 * Reject peer regexes that risk catastrophic backtracking before invoking `new RegExp`.
 * Blocks overly long patterns, backreferences, excessive repetition bounds, and
 * quantified groups containing nested quantifiers or alternation.
 */
export function isSafePeerRegex(pattern: string): boolean {
  if (pattern.length > MAX_PEER_REGEX_LENGTH) return false
  const stack: { hasQuantifier: boolean; hasAlternation: boolean }[] = []
  let inCharClass = false
  let justClosed: { hasQuantifier: boolean; hasAlternation: boolean } | undefined

  const readQuantifierEnd = (start: number): { end: number; repeatsMultiple: boolean } | undefined => {
    const ch = pattern[start]
    if (ch === '+' || ch === '*') {
      const end = pattern[start + 1] === '?' ? start + 2 : start + 1
      return { end, repeatsMultiple: true }
    }
    if (ch === '?') {
      const end = pattern[start + 1] === '?' ? start + 2 : start + 1
      return { end, repeatsMultiple: false }
    }
    if (ch !== '{') return undefined
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(start))
    if (!match) return undefined
    const min = Number(match[1])
    const maxRaw = match[2]
    const max = maxRaw === undefined ? min : maxRaw === '' ? Number.POSITIVE_INFINITY : Number(maxRaw)
    if (min > MAX_PEER_QUANTIFIER || (Number.isFinite(max) && max > MAX_PEER_QUANTIFIER)) {
      return { end: -1, repeatsMultiple: true }
    }
    const after = start + match[0].length
    const end = pattern[after] === '?' ? after + 1 : after
    return { end, repeatsMultiple: max > 1 }
  }

  for (let i = 0; i < pattern.length; ) {
    const ch = pattern[i]!
    if (ch === '\\') {
      const next = pattern[i + 1]
      if (!inCharClass && next !== undefined && ((next >= '1' && next <= '9') || (next === 'k' && pattern[i + 2] === '<'))) {
        return false
      }
      justClosed = undefined
      i += 2
      continue
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false
      i += 1
      continue
    }
    if (ch === '[') {
      inCharClass = true
      justClosed = undefined
      i += 1
      continue
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false })
      justClosed = undefined
      i += 1
      continue
    }
    if (ch === ')') {
      justClosed = stack.pop()
      const top = stack.at(-1)
      if (justClosed !== undefined && top !== undefined) {
        top.hasQuantifier = top.hasQuantifier || justClosed.hasQuantifier
        top.hasAlternation = top.hasAlternation || justClosed.hasAlternation
      }
      i += 1
      continue
    }
    if (ch === '|') {
      const top = stack.at(-1)
      if (top !== undefined) top.hasAlternation = true
      justClosed = undefined
      i += 1
      continue
    }
    const quant = readQuantifierEnd(i)
    if (quant !== undefined) {
      if (quant.end === -1) return false
      if (justClosed !== undefined && quant.repeatsMultiple && (justClosed.hasQuantifier || justClosed.hasAlternation)) {
        return false
      }
      const top = stack.at(-1)
      if (top !== undefined) top.hasQuantifier = true
      justClosed = undefined
      i = quant.end
      continue
    }
    justClosed = undefined
    i += 1
  }
  return true
}

function validateStringConstraints(value: string, item: AcpTextQuestionItem): string | undefined {
  const len = codePointLength(value)
  if (item.minLength !== undefined && len < item.minLength) {
    return `Answer for "${item.question}" must be at least ${String(item.minLength)} characters`
  }
  if (item.maxLength !== undefined && len > item.maxLength) {
    return `Answer for "${item.question}" must be at most ${String(item.maxLength)} characters`
  }
  if (item.pattern !== undefined) {
    if (!isSafePeerRegex(item.pattern)) return undefined
    try {
      if (!new RegExp(item.pattern).test(value)) {
        return `Answer for "${item.question}" does not match the required pattern`
      }
    } catch {
      // Ignore malformed peer regexes instead of blocking valid user input.
    }
  }
  return undefined
}

/**
 * Validate submitted answers against a parsed form-elicitation schema and
 * produce both the ACP wire response and DSH transcript answer batch.
 */
export function encodeFormElicitationAnswers(
  parsed: ParsedFormElicitation,
  answers: readonly AcpQuestionAnswerItem[],
): EncodeElicitationResult {
  const byId = new Map<string, AcpQuestionAnswerItem>()
  for (const answer of answers) {
    if (byId.has(answer.id)) return { ok: false, message: `duplicate answer for question "${answer.id}"` }
    byId.set(answer.id, answer)
  }

  const content: Record<string, AcpElicitationContentValue> = {}
  const dshAnswers: DshLoggedAnswer[] = []

  for (const field of parsed.fields) {
    const id = field.item.id
    const answer = byId.get(id)
    const selected = answer?.selected ?? []
    const custom = (answer?.custom ?? '').trim()

    switch (field.kind) {
      case 'empty-confirm': {
        const picked = selected[0]
        if (picked === 'true') {
          dshAnswers.push({ id, selected: ['Yes'] })
          return { ok: true, response: { action: 'accept', content: {} }, dshAnswers }
        }
        if (picked === 'false') {
          dshAnswers.push({ id, selected: ['No'] })
          return { ok: true, response: { action: 'decline' }, dshAnswers }
        }
        return { ok: false, message: `please confirm "${field.item.question}"` }
      }

      case 'select': {
        if (custom !== '' && !field.item.allowCustom) {
          return { ok: false, message: `custom answers are not accepted for "${field.item.question}"` }
        }
        const chosen: ParsedChoice[] = []
        for (const value of selected) {
          const choice = field.choicesByValue.get(value)
          if (choice === undefined) return { ok: false, message: `invalid selection for "${field.item.question}"` }
          if (!chosen.includes(choice)) chosen.push(choice)
        }
        if (!field.item.multiSelect && chosen.length > 1) {
          return { ok: false, message: `invalid selection for "${field.item.question}"` }
        }
        if (chosen.length === 0 && custom === '') {
          if (field.item.required) return { ok: false, message: `please answer "${field.item.question}"` }
          dshAnswers.push({ id, selected: [] })
          break
        }
        if (field.item.multiSelect) {
          const count = chosen.length + (custom !== '' ? 1 : 0)
          if (field.item.minItems !== undefined && count < field.item.minItems) {
            return { ok: false, message: `select at least ${String(field.item.minItems)} option(s) for "${field.item.question}"` }
          }
          if (field.item.maxItems !== undefined && count > field.item.maxItems) {
            return { ok: false, message: `select at most ${String(field.item.maxItems)} option(s) for "${field.item.question}"` }
          }
          const wireValues = chosen.map(choice => choice.wireValue)
          if (custom !== '') {
            if (field.companionKey !== undefined) {
              content[field.companionKey] = custom
              if (field.otherSentinelWireValue !== undefined && !wireValues.includes(field.otherSentinelWireValue)) {
                wireValues.push(field.otherSentinelWireValue)
              }
            } else if (field.allowCustomDirectly && !wireValues.includes(custom)) {
              wireValues.push(custom)
            }
          }
          if (wireValues.length > 0) content[field.propertyKey] = wireValues
          dshAnswers.push({
            id,
            selected: chosen.map(choice => toCanonicalDshOptionLabel(choice.displayLabel, choice.recommended)),
            ...custom === '' ? {} : { custom },
          })
          break
        }

        const picked = chosen[0]
        if (custom !== '') {
          if (field.companionKey !== undefined) {
            content[field.companionKey] = custom
            if (picked !== undefined && field.otherSentinelWireValue === undefined) {
              content[field.propertyKey] = picked.wireValue
              dshAnswers.push({
                id,
                selected: [toCanonicalDshOptionLabel(picked.displayLabel, picked.recommended)],
                custom,
              })
              break
            }
            if (field.otherSentinelWireValue !== undefined) {
              content[field.propertyKey] = field.otherSentinelWireValue
            }
          } else if (field.allowCustomDirectly) {
            content[field.propertyKey] = custom
          }
          dshAnswers.push({ id, selected: [], custom })
          break
        }
        content[field.propertyKey] = picked!.wireValue
        dshAnswers.push({
          id,
          selected: [toCanonicalDshOptionLabel(picked!.displayLabel, picked!.recommended)],
        })
        break
      }

      case 'boolean': {
        const picked = selected[0]
        if (picked === undefined || picked === '') {
          if (field.item.required) return { ok: false, message: `please answer "${field.item.question}"` }
          dshAnswers.push({ id, selected: [] })
          break
        }
        if (picked !== 'true' && picked !== 'false') {
          return { ok: false, message: `invalid selection for "${field.item.question}"` }
        }
        const boolValue = picked === 'true'
        content[field.propertyKey] = boolValue
        dshAnswers.push({ id, selected: [boolValue ? 'Yes' : 'No'] })
        break
      }

      case 'text': {
        if (custom === '') {
          if (field.item.required) return { ok: false, message: `please answer "${field.item.question}"` }
          dshAnswers.push({ id, selected: [] })
          break
        }
        const violation = validateStringConstraints(custom, field.item)
        if (violation !== undefined) return { ok: false, message: violation }
        content[field.propertyKey] = custom
        dshAnswers.push({ id, selected: [], custom })
        break
      }

      case 'number': {
        if (custom === '') {
          if (field.item.required) return { ok: false, message: `please answer "${field.item.question}"` }
          dshAnswers.push({ id, selected: [] })
          break
        }
        const numeric = Number(custom)
        if (!Number.isFinite(numeric)) return { ok: false, message: `enter a valid number for "${field.item.question}"` }
        if (field.item.integer && !Number.isInteger(numeric)) {
          return { ok: false, message: `enter a whole number for "${field.item.question}"` }
        }
        if (field.item.minimum !== undefined && numeric < field.item.minimum) {
          return { ok: false, message: `value for "${field.item.question}" must be at least ${String(field.item.minimum)}` }
        }
        if (field.item.maximum !== undefined && numeric > field.item.maximum) {
          return { ok: false, message: `value for "${field.item.question}" must be at most ${String(field.item.maximum)}` }
        }
        content[field.propertyKey] = numeric
        dshAnswers.push({ id, selected: [], custom })
        break
      }
    }
  }

  return { ok: true, response: { action: 'accept', content }, dshAnswers }
}

function hasQuestionShapeHints(entry: Record<string, unknown>): boolean {
  return typeof entry.question === 'string'
    && (Array.isArray(entry.options) || entry.is_multi_select !== undefined || entry.multiSelect !== undefined || entry.multi_select !== undefined)
}

/**
 * Recognize and normalize structured question tool calls emitted by ACP agents
 * (Antigravity `ask_question`, Claude `AskUserQuestion`, Codex
 * `request_user_input`, OpenCode `question`) into DSH's `ask_user_question`
 * transcript argument shape.
 */
export function parseRawQuestionToolInput(
  title: string,
  toolKind: string | undefined,
  rawInput: unknown,
): readonly DshLoggedQuestion[] | undefined {
  if (toolKind !== undefined) {
    const normalizedKind = toolKind.toLowerCase()
    if (normalizedKind !== 'other' && normalizedKind !== 'think') return undefined
  }
  if (!isRecord(rawInput) || !Array.isArray(rawInput.questions) || rawInput.questions.length === 0) {
    return undefined
  }
  if (!QUESTION_TOOL_TITLE_RE.test(title) && !rawInput.questions.some(entry => isRecord(entry) && hasQuestionShapeHints(entry))) {
    return undefined
  }

  const usedIds = new Set<string>()
  const normalized: DshLoggedQuestion[] = []
  for (let index = 0; index < rawInput.questions.length; index += 1) {
    const entry = rawInput.questions[index]
    if (!isRecord(entry) || typeof entry.question !== 'string' || entry.question.trim() === '') return undefined
    let id = nonEmptyString(entry.id) ?? `q${String(index)}`
    if (usedIds.has(id)) {
      let suffix = 2
      while (usedIds.has(`${id}_${String(suffix)}`)) suffix += 1
      id = `${id}_${String(suffix)}`
    }
    usedIds.add(id)

    const header = nonEmptyString(entry.header)
    const detail = nonEmptyString(entry.detail)
    const multiSelect = (entry.is_multi_select ?? entry.multiSelect ?? entry.multi_select ?? entry.multiple) === true
    let options: { readonly label: string; readonly description?: string }[] | undefined
    if (Array.isArray(entry.options)) {
      const parsedOptions: { readonly label: string; readonly description?: string }[] = []
      for (const option of entry.options) {
        if (typeof option === 'string' && option.trim() !== '') {
          const { label, recommended } = stripRecommendationMarker(option)
          parsedOptions.push({ label: toCanonicalDshOptionLabel(label, recommended) })
        } else if (isRecord(option) && typeof option.label === 'string' && option.label.trim() !== '') {
          const { label, recommended } = stripRecommendationMarker(option.label)
          const description = nonEmptyString(option.description)
          parsedOptions.push({
            label: toCanonicalDshOptionLabel(label, recommended),
            ...description === undefined ? {} : { description },
          })
        }
      }
      if (parsedOptions.length > 0) options = parsedOptions
    }

    normalized.push({
      id,
      question: entry.question.trim(),
      ...header === undefined ? {} : { header },
      ...detail === undefined ? {} : { detail },
      ...options === undefined ? {} : { options },
      ...multiSelect ? { multi_select: true } : {},
    })
  }
  return normalized
}
