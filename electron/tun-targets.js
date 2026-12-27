// Только контрольные запросы. Произвольные URL из подписки или настроек сюда не попадают.
// Размеры и SHA-256 относятся к полным ответам с Accept-Encoding: identity.
// Тело файла обрабатывается потоком, на диск не пишется и не исполняется.
const jquery = {
  size: 87533,
  digest: '/JqT3SQfawRcv/BIHPThkBvs0OEvtFFmqPF/lYI/Cxo=',
}
const files = [
  {
    url: 'https://speed.cloudflare.com/__down?bytes=16384',
    size: 16384,
    digest: 'EeyP9dNfBOrt780C/8U5HF6dQymevXOTFtPDA61vNnI=',
  },
  { url: 'https://code.jquery.com/jquery-3.7.1.min.js', ...jquery },
  { url: 'https://ajax.googleapis.com/ajax/libs/jquery/3.7.1/jquery.min.js', ...jquery },
]

const quick = [
  { url: 'https://www.gstatic.com/generate_204', status: 204 },
  { url: 'https://cp.cloudflare.com/generate_204', status: 204 },
  {
    url: 'https://detectportal.firefox.com/success.txt',
    size: 8,
    digest: 'gbK9TqmMjbZlVPvI12N6GmmhMPMx/rcyt1yqtMSGj9U=',
  },
]
const hosts = [...new Set([...files, ...quick].map(target => new URL(target.url).hostname))]

const BUDGET_MS = 12000
const STAGGER = [0, 1300, 3200]

module.exports = { files, quick, hosts, BUDGET_MS, STAGGER }
