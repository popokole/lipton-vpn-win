import { ActionButton } from './ui/Pressables'
import { Icon } from './ui'

// При подключении можно сразу отменить попытку, при отключении ждём завершения.
export default function ConnectButton({ status, onConnect, disabled = false }) {
  const pending = status === 'connecting' || status === 'disconnecting'
  const on = status === 'connected' || status === 'reconnecting'
  const label =
    status === 'connecting' ? 'Отменить' :
    status === 'disconnecting' ? 'Отключение…' :
    on ? 'Отключить' : 'Подключить'

  return (
    <ActionButton
      variant={on || pending ? 'connectOn' : 'connectOff'}
      onClick={onConnect}
      disabled={status === 'disconnecting' || disabled}
      aria-busy={pending || undefined}
    >
      {pending ? <span className="ui-spinner" aria-hidden="true" /> : <Icon name="power" size={18} />}
      <span>{label}</span>
    </ActionButton>
  )
}
