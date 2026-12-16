import test from 'node:test'
import assert from 'node:assert/strict'
import { isExcluded } from '../lib/exclude.js'

test('session state is excluded only at the home root', () => {
  assert.equal(isExcluded('sessions', 'sessions', true), true)
  assert.equal(isExcluded('plugins/example/sessions', 'sessions', true), false)
  assert.equal(isExcluded('sessions/session.json', 'session.json', false), true)
  assert.equal(isExcluded('plugins/example/sessions/session.json', 'session.json', false), false)
})

test('browser and keychain state is excluded at any depth', () => {
  assert.equal(isExcluded('electron-user-data/Network', 'Network', true), true)
  assert.equal(isExcluded('electron-user-data/Network/Cookies', 'Cookies', false), true)
  assert.equal(isExcluded('electron-user-data/Local Storage/leveldb/000003.log', '000003.log', false), true)
  assert.equal(isExcluded('nested/.aws/credentials', 'credentials', false), true)
})
