import { useCallback, useEffect, useState } from 'react'

// Interactive cards live in virtualized chat rows. Their unfinished input is kept
// here in memory only so a row unmounted while the user scrolls does not lose it.
const drafts = new Map<string, unknown>()

type Initial<T> = T | (() => T)
const initialOf = <T>(initial: Initial<T>): T => typeof initial === 'function' ? (initial as () => T)() : initial

export function usePersistentState<T>(key: string, initial: Initial<T>): [T, (next: T | ((prev: T) => T)) => void] {
  const read = () => drafts.has(key) ? drafts.get(key) as T : initialOf(initial)
  const [value, setValue] = useState<T>(read)
  useEffect(() => { setValue(read()) }, [key])
  const set = useCallback((next: T | ((prev: T) => T)) => {
    setValue(prev => {
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next
      drafts.set(key, resolved)
      return resolved
    })
  }, [key])
  return [value, set]
}

export function clearPersistentState(key: string): void {
  drafts.delete(key)
}

export function clearPersistentStatePrefix(prefix: string): void {
  for (const key of [...drafts.keys()]) {
    if (key === prefix || key.startsWith(`${prefix}:`) || key.startsWith(`${prefix}/`)) drafts.delete(key)
  }
}

export function persistentStateSnapshot(): Record<string, unknown> {
  return Object.fromEntries(drafts)
}
