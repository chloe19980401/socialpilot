export const LEGACY_HANDLE = 'wonlyglobal'

export function handleOf(value: unknown) {
  return String(value ?? '').trim().replace(/^@/, '').toLowerCase()
}
