import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChannelSnapshot } from '../../lib/autopost/api'
import { QuietHours } from './QuietHours'

const api = vi.hoisted(() => ({ saveSettings: vi.fn() }))
vi.mock('../../lib/autopost/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/autopost/api')>()),
  saveSettings: api.saveSettings,
}))

function snap(quietHours: number[] | undefined): ChannelSnapshot {
  return {
    channel: 'discord',
    messages: ['いつもの文'],
    hours: [null],
    schedule: { hour: 12, activeIndexes: [0], idle: false, nextHour: null, quiet: false },
    archive: [],
    version: 1,
    savedAt: null,
    status: null,
    paused: false,
    pausedAt: null,
    pauseReady: true,
    limits: { maxLength: 1000, maxMessages: 10 },
    settings: quietHours === undefined ? undefined : { intervalMinutes: 60, quietHours },
  }
}

const select = (name: RegExp) => screen.getByRole('combobox', { name }) as HTMLSelectElement

describe('QuietHours（投稿しない時間帯）', () => {
  beforeEach(() => {
    api.saveSettings.mockReset()
  })

  it('決めていなければ「一日中、投稿します」。古いサーバー（項目なし）でも同じ', () => {
    render(<QuietHours channel="discord" snapshot={snap(undefined)} onChanged={() => {}} />)
    expect(screen.getByText('決めていません。一日中、投稿します。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '保存する' })).not.toBeInTheDocument()
  })

  it('3時〜6時と17時〜20時を決めて保存すると、その「時」だけを送り、保存しましたと出す', async () => {
    const onChanged = vi.fn()
    api.saveSettings.mockResolvedValue(snap([3, 4, 5, 17, 18, 19]))
    const { rerender } = render(<QuietHours channel="discord" snapshot={snap([])} onChanged={onChanged} />)

    fireEvent.click(screen.getByRole('button', { name: '投稿しない時間帯を決める' }))
    // 最初の範囲は本人の例の 3時〜6時
    expect(select(/投稿しない時間帯の開始/).value).toBe('3')
    expect(select(/投稿しない時間帯の終了/).value).toBe('6')

    fireEvent.click(screen.getByRole('button', { name: '別の時間帯も休む' }))
    fireEvent.change(select(/2つ目の時間帯の開始/), { target: { value: '17' } })
    fireEvent.change(select(/2つ目の時間帯の終了/), { target: { value: '20' } })

    fireEvent.click(screen.getByRole('button', { name: '保存する' }))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(api.saveSettings).toHaveBeenCalledWith('discord', { quietHours: [3, 4, 5, 17, 18, 19] })
    rerender(<QuietHours channel="discord" snapshot={snap([3, 4, 5, 17, 18, 19])} onChanged={onChanged} />)
    expect(screen.getByText('保存しました')).toBeInTheDocument()
    expect(screen.getByText('3時〜6時・17時〜20時は投稿しません。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '保存する' })).not.toBeInTheDocument()
  })

  it('「保存する」を押すまでは送らない。「やめる」で保存済みに戻る', () => {
    render(<QuietHours channel="discord" snapshot={snap([3, 4, 5])} onChanged={() => {}} />)
    fireEvent.change(select(/投稿しない時間帯の終了/), { target: { value: '8' } })
    expect(api.saveSettings).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'やめる' }))
    expect(select(/投稿しない時間帯の終了/).value).toBe('6')
  })

  it('外すと空を送る（一日中投稿するに戻す）', async () => {
    api.saveSettings.mockResolvedValue(snap([]))
    render(<QuietHours channel="discord" snapshot={snap([3, 4, 5])} onChanged={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: '投稿しない時間帯「3時〜6時」を外す' }))
    fireEvent.click(screen.getByRole('button', { name: '保存する' }))
    await waitFor(() => expect(api.saveSettings).toHaveBeenCalledWith('discord', { quietHours: [] }))
  })

  it('保存に失敗したら理由を出し、書きかけは残す', async () => {
    api.saveSettings.mockImplementation(async () => {
      throw new Error('投稿しない時間帯が正しくありません')
    })
    render(<QuietHours channel="discord" snapshot={snap([])} onChanged={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: '投稿しない時間帯を決める' }))
    fireEvent.click(screen.getByRole('button', { name: '保存する' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('投稿しない時間帯が正しくありません')
    expect(screen.getByRole('button', { name: '保存する' })).toBeInTheDocument()
  })
})
