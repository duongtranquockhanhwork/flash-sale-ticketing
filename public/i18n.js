/** Every text on the page, in English and in Vietnamese. */

const plural = (n, one, many) => `${number(n)} ${n === 1 ? one : many}`;

const TEXTS = {
  otherLanguage: ['Tiếng Việt', 'English'],
  footer: [
    'A demo: the bank is simulated and no card is ever charged. Every browser tab is another buyer.',
    'Bản demo: ngân hàng là giả lập, không có thẻ nào bị trừ tiền. Mỗi tab trình duyệt là một người mua.',
  ],
  sourceCode: ['Source code', 'Mã nguồn'],
  stage: ['Stage', 'Sân khấu'],

  // The sale
  sold: ['Sold', 'Đã bán'],
  processing: ['Paying', 'Đang trả tiền'],
  held: ['Held', 'Đang giữ'],
  available: ['Available', 'Còn trống'],
  noSale: ['Nothing is on sale at the moment', 'Hiện chưa có đợt bán nào'],
  offline: ['Connection lost, trying again', 'Mất kết nối, đang thử lại'],
  opensIn: [(time) => `On sale in ${time}`, (time) => `Mở bán sau ${time}`],
  onSale: ['On sale now', 'Đang mở bán'],
  soldOut: ['Sold out', 'Đã hết vé'],
  left: [(n) => `${number(n)} left`, (n) => `còn ${number(n)} vé`],
  noneLeft: ['None left right now', 'Tạm hết vé'],
  newerSale: ['A new sale has started.', 'Đã có đợt bán mới.'],
  goToNewer: ['Go to it', 'Chuyển sang'],

  // Waiting
  oneMoment: ['One moment', 'Chờ một chút'],
  opensSoon: ['Opening soon', 'Sắp mở bán'],
  waitingRoom: ['You are in the waiting room', 'Bạn đang ở phòng chờ'],
  inLine: ['You are in line', 'Bạn đang xếp hàng'],
  ticketsOnSaleIn: ['Tickets go on sale in', 'Mở bán sau'],
  yourPlace: ['Your place in line', 'Số thứ tự của bạn'],
  yourTurnIn: [
    (n, time) => `${plural(n, 'person', 'people')} ahead of you, about ${time} to go`,
    (n, time) => `Còn ${number(n)} người trước bạn, khoảng ${time} nữa tới lượt`,
  ],
  drawingPlaces: ['Places are being drawn', 'Đang bốc số thứ tự'],
  waitingNote: [
    (n) =>
      `${plural(n, 'person is', 'people are')} waiting. When the sale opens, everybody here gets a random place, so being early or quick is no advantage.`,
    (n) =>
      `${number(n)} người đang chờ. Khi mở bán, mỗi người ở đây được bốc một số thứ tự ngẫu nhiên, nên vào sớm hay bấm nhanh cũng không lợi hơn.`,
  ],
  lineNote: [
    'You keep your place if you reload the page.',
    'Tải lại trang vẫn giữ nguyên số thứ tự.',
  ],

  // Buying
  pickTickets: ['Pick your tickets', 'Chọn vé'],
  whichTickets: ['Which tickets', 'Loại vé'],
  howMany: ['How many', 'Số lượng'],
  fewer: ['One less', 'Bớt một vé'],
  more: ['One more', 'Thêm một vé'],
  holdTickets: [(n) => `Hold ${plural(n, 'ticket', 'tickets')}`, (n) => `Giữ ${number(n)} vé`],
  holdNote: [
    (total, seconds) => `${total} in total. You then have ${seconds} seconds to pay.`,
    (total, seconds) => `Tổng cộng ${total}. Sau đó bạn có ${seconds} giây để thanh toán.`,
  ],
  comeBackNote: [
    'Tickets come back when somebody runs out of time or a card is declined.',
    'Vé sẽ quay lại khi có người hết giờ giữ hoặc thẻ bị từ chối.',
  ],
  soldOutNote: ['Every ticket has been paid for.', 'Tất cả vé đều đã được thanh toán.'],
  limitNote: [
    (n) => `You have bought ${n} tickets, the most one person may buy.`,
    (n) => `Bạn đã mua ${n} vé, mức tối đa cho một người.`,
  ],
  timeToPay: [(time) => `${time} to pay`, (time) => `Còn ${time}`],
  testCard: ['Pay with a test card', 'Thanh toán bằng thẻ thử'],
  cardWorks: ['A card that works', 'Thẻ dùng được'],
  cardDeclined: ['A card that is declined', 'Thẻ bị từ chối'],
  bankTimesOut: ['The bank times out', 'Ngân hàng trả lời quá chậm'],
  pay: [(amount) => `Pay ${amount}`, (amount) => `Thanh toán ${amount}`],
  giveBack: ['Give the tickets back', 'Trả lại vé'],
  paying: ['Paying', 'Đang thanh toán'],
  payingNote: [
    'The tickets are yours until the bank answers.',
    'Vé vẫn được giữ cho bạn tới khi ngân hàng trả lời.',
  ],
  bankSlow: [
    'The bank has not answered yet. We keep asking, your tickets stay reserved, and you are charged once at most.',
    'Ngân hàng chưa trả lời. Hệ thống sẽ hỏi lại, vé vẫn được giữ và bạn chỉ bị trừ tiền tối đa một lần.',
  ],
  ticketNumbers: [
    (tier, n) => `${tier}, ticket ${n === 1 ? 'number' : 'numbers'}`,
    (tier) => `${tier}, vé số`,
  ],
  paid: [(amount) => `Paid ${amount}`, (amount) => `Đã thanh toán ${amount}`],
  buyMore: ['Buy more tickets', 'Mua thêm vé'],
  myTickets: [(list) => `Your tickets: ${list}`, (list) => `Vé của bạn: ${list}`],
  numbers: [
    (tier, serials) => `${tier} no. ${serials}`,
    (tier, serials) => `${tier} số ${serials}`,
  ],

  // What went wrong. The keys in capitals are the error codes of the API.
  DECLINED: [
    'The card was declined, so the tickets are back on sale.',
    'Thẻ bị từ chối nên vé đã được bán lại.',
  ],
  HOLD_EXPIRED: [
    'Time ran out and the tickets went back on sale.',
    'Đã hết giờ giữ vé, vé được bán lại cho người khác.',
  ],
  HOLD_LOST: [
    'The server lost its memory and your hold with it. Nothing was charged, please pick again.',
    'Máy chủ vừa mất dữ liệu tạm, trong đó có lượt giữ vé của bạn. Bạn chưa bị trừ tiền, hãy chọn lại.',
  ],
  SOLD_OUT: ['Somebody was faster. Those tickets are gone.', 'Có người nhanh tay hơn, vé đã hết.'],
  LIMIT_EXCEEDED: [
    'That is more than one person may buy.',
    'Số vé này vượt quá mức cho phép của một người.',
  ],
  CROWD_TOO_BIG: [
    'There are too many buyers already. Wait until some have left.',
    'Đang có quá nhiều người mua. Chờ bớt người rồi gửi tiếp nhé.',
  ],
  UNAVAILABLE: [
    'The server does not answer. Please try again.',
    'Máy chủ không trả lời. Bạn thử lại nhé.',
  ],

  // Backstage
  backstage: ['Backstage', 'Hậu trường'],
  backstageLead: [
    'Start a sale, send a crowd, and break something while they are paying. The numbers still have to add up.',
    'Mở một đợt bán, cho đám đông vào, rồi phá hỏng thứ gì đó lúc họ đang trả tiền. Các con số vẫn phải khớp.',
  ],
  aSale: ['1. Open the sale', '1. Mở bán'],
  withWaitingRoom: [
    'With a waiting room that lets in 40 people per second',
    'Có phòng chờ, mỗi giây cho 40 người vào mua',
  ],
  startSale: ['Start a new sale', 'Mở đợt bán mới'],
  aCrowd: ['2. Send a crowd', '2. Cho đám đông vào'],
  buyers: [(n) => plural(n, 'buyer', 'buyers'), (n) => `${number(n)} người mua`],
  sendCrowd: ['Send the crowd', 'Cho đám đông vào'],
  crowdProgress: [
    (gone, size) => `${number(gone)} of ${number(size)} have bought a ticket or given up`,
    (gone, size) => `${number(gone)} trên ${number(size)} người đã mua xong hoặc bỏ cuộc`,
  ],
  breakSomething: ['3. Break something', '3. Phá hỏng thứ gì đó'],
  killWorker: ['Kill a worker', 'Tắt ngang một worker'],
  killWorkerNote: [
    'Another one takes over the payments it was making.',
    'Worker khác nhận tiếp các khoản đang thanh toán dở.',
  ],
  wipeRedis: ['Wipe Redis', 'Xoá sạch Redis'],
  wipeRedisNote: [
    'All counters and holds are gone. PostgreSQL knows what was sold.',
    'Mất hết số đếm và lượt giữ vé. PostgreSQL vẫn nhớ đã bán gì.',
  ],
  closeBank: ['Close the bank for 10 seconds', 'Cho ngân hàng sập 10 giây'],
  closeBankNote: [
    'Payments wait and are tried again, but never charged twice.',
    'Thanh toán được chờ và thử lại, nhưng không trừ tiền hai lần.',
  ],
  chartTitle: ['Tickets since the sale opened', 'Số vé từ lúc mở bán'],
  time: ['Time', 'Thời điểm'],
  asTable: ['Show as a table', 'Xem dạng bảng'],
  nothingYet: ['The chart starts when the sale opens.', 'Biểu đồ bắt đầu khi mở bán.'],
  recountTitle: ['Counted again from the database', 'Đếm lại từ cơ sở dữ liệu'],
  recountIssued: [
    (issued, all) => `${number(issued)} of ${number(all)} tickets issued, never more`,
    (issued, all) => `Đã phát ${number(issued)} trên ${number(all)} vé, không bao giờ hơn`,
  ],
  recountPaid: [
    (issued, paid) => `${number(issued)} issued, ${number(paid)} paid for`,
    (issued, paid) => `Phát ${number(issued)} vé, trả tiền ${number(paid)} vé`,
  ],
  recountCharged: [
    (charged, paid, open) =>
      `${number(charged)} cards charged for ${plural(paid, 'order', 'orders')}${open ? ` and ${number(open)} about to be confirmed` : ''}`,
    (charged, paid, open) =>
      `Trừ tiền ${number(charged)} lần cho ${number(paid)} đơn${open ? ` và ${number(open)} đơn sắp xác nhận` : ''}`,
  ],
  recountSerials: [
    'No ticket number missing or given out twice',
    'Không số vé nào bị sót hay bị trùng',
  ],
  gateTitle: ['At the gate', 'Ở cửa bán vé'],
  gateHolds: ['Holds granted', 'Lượt giữ vé thành công'],
  gateSoldOut: ['Turned away, sold out', 'Phải về vì hết vé'],
  gateExpired: ['Holds that expired', 'Lượt giữ vé hết giờ'],
  gateDeclined: ['Cards declined', 'Thẻ bị từ chối'],
  gateBusiest: ['Attempts in the busiest second', 'Lượt mua trong giây cao điểm'],
  gateWorkers: ['Workers running', 'Worker đang chạy'],

  // The log of failures and repairs
  'worker-killed': ['A worker was killed', 'Một worker bị tắt ngang'],
  'worker-started': ['A new worker took its place', 'Worker mới vào thay'],
  'redis-wiped': ['Redis lost everything', 'Redis mất sạch dữ liệu'],
  'counters-rebuilt': ['Counters rebuilt from PostgreSQL', 'Số đếm được dựng lại từ PostgreSQL'],
  'bank-down': ['The bank stopped answering', 'Ngân hàng ngừng trả lời'],
  'bank-up': ['The bank is back', 'Ngân hàng hoạt động lại'],
  'jobs-recovered': [
    (n) => `${plural(n, 'payment', 'payments')} of a dead worker handed to another one`,
    (n) => `${number(n)} khoản thanh toán của worker đã chết được giao cho worker khác`,
  ],
  'orders-requeued': [
    (n) => `${plural(n, 'order', 'orders')} found in PostgreSQL and queued again`,
    (n) => `${number(n)} đơn được tìm lại trong PostgreSQL và xếp hàng xử lý tiếp`,
  ],
  'holds-settled': [
    (n) => `${plural(n, 'finished order', 'finished orders')} caught up with in Redis`,
    (n) => `${number(n)} đơn đã xong được cập nhật lại vào Redis`,
  ],
  'checkouts-abandoned': [
    (n) => `${plural(n, 'interrupted checkout', 'interrupted checkouts')} undone`,
    (n) => `${number(n)} lượt đặt vé dở dang được huỷ`,
  ],
};

/** What the demo sale is called in the database, in Vietnamese. */
const NAMES = {
  'Front row': 'Hàng đầu',
  Floor: 'Sàn chính',
  Balcony: 'Ban công',
  'Rooftop stage, Ho Chi Minh City': 'Sân khấu sân thượng, TP. Hồ Chí Minh',
};

const wanted = localStorage.language ?? navigator.language.slice(0, 2);
let language = wanted === 'vi' ? 'vi' : 'en';

export function switchLanguage() {
  language = language === 'vi' ? 'en' : 'vi';
  localStorage.language = language;
}

export function t(key, ...args) {
  const text = TEXTS[key][language === 'vi' ? 1 : 0];
  return typeof text === 'function' ? text(...args) : text;
}

export const known = (key) => key in TEXTS;
export const name = (english) => (language === 'vi' && NAMES[english]) || english;
export const number = (n) => n.toLocaleString(language);
export const money = (vnd) => `${number(vnd)} ₫`;

/** 75000 becomes 1:15. */
export function clock(ms) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** The evening of the concert, always in the time zone of the venue. */
export function showTime(date) {
  const format = (options) =>
    new Date(date).toLocaleString(language, { timeZone: 'Asia/Ho_Chi_Minh', ...options });
  const day = format({ weekday: 'long', day: 'numeric', month: 'long' });
  return `${day}, ${format({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`;
}

/** Fills in the texts that never change while the page is open. */
export function translatePage() {
  document.documentElement.lang = language;
  for (const node of document.querySelectorAll('[data-t]')) node.textContent = t(node.dataset.t);
  for (const node of document.querySelectorAll('[data-label]')) {
    node.setAttribute('aria-label', t(node.dataset.label));
  }
}
