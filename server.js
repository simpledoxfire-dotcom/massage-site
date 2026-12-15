const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_LOCAL = path.join(__dirname, 'bookings.json');

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'massaж2026';
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TG_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';
const BASE_URL = (process.env.BASE_URL || '').replace(/\/$/, '');

const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const GH_REPO = process.env.GITHUB_REPO || '';
const GH_PATH = process.env.GITHUB_PATH || 'bookings.json';

const ADDRESS = 'г. Железногорск, Курская область, ул. Ленина, 63';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const SERVICES = [
  { id: 1, name: 'Шейно-воротниковая зона', duration: 30, price: 700, individual: false },
  { id: 2, name: 'Спина', duration: 45, price: 1200, individual: false },
  { id: 3, name: 'Общий лечебный массаж', duration: 60, price: 2200, individual: false },
  { id: 4, name: 'Расслабляющий массаж без ароматерапии', duration: 60, price: 2000, individual: false },
  { id: 5, name: 'Курс 10 сеансов (60 мин)', duration: 60, price: 0, individual: true }
];

const WORK_START_MIN = 9 * 60;
const WORK_END_MIN = 17 * 60;
const BUFFER_MIN = 15;
const SLOT_STEP = 30;

let cachedBotUsername = process.env.TELEGRAM_BOT_USERNAME || '';

function timeToMin(t) {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

function minToTime(m) {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function isValidWorkDay(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  return d.getDay() !== 0;
}

function escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function readBookings() {
  if (GH_TOKEN && GH_REPO) {
    try {
      const url = `https://api.github.com/repos/${GH_REPO}/contents/${GH_PATH}`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${GH_TOKEN}`, 'User-Agent': 'massage-app' }
      });
      if (res.status === 404) return { data: [], sha: null };
      if (!res.ok) throw new Error('GitHub read error ' + res.status);
      const json = await res.json();
      const content = Buffer.from(json.content, 'base64').toString('utf8');
      return { data: JSON.parse(content || '[]'), sha: json.sha };
    } catch (e) {
      console.error('GitHub read fallback:', e.message);
    }
  }
  try {
    if (!fs.existsSync(DB_LOCAL)) return { data: [], sha: null };
    return { data: JSON.parse(fs.readFileSync(DB_LOCAL, 'utf8')), sha: null };
  } catch {
    return { data: [], sha: null };
  }
}

async function saveBookings(data, sha) {
  const text = JSON.stringify(data, null, 2);
  if (GH_TOKEN && GH_REPO) {
    const url = `https://api.github.com/repos/${GH_REPO}/contents/${GH_PATH}`;
    const body = {
      message: 'Обновление записей на массаж',
      content: Buffer.from(text, 'utf8').toString('base64')
    };
    if (sha) body.sha = sha;
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${GH_TOKEN}`,
        'Content-Type': 'application/json',
        'User-Agent': 'massage-app'
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) console.error('GitHub save error:', await res.text());
    return;
  }
  fs.writeFileSync(DB_LOCAL, text);
}

async function getBotUsername() {
  if (cachedBotUsername) return cachedBotUsername;
  if (!TG_TOKEN) return '';
  try {
    const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/getMe`);
    const json = await res.json();
    if (json.ok && json.result && json.result.username) {
      cachedBotUsername = json.result.username;
    }
  } catch (e) {
    console.error('getMe error:', e.message);
  }
  return cachedBotUsername;
}

async function sendTelegram(chatId, text) {
  if (!TG_TOKEN || !chatId) return { ok: false, reason: 'Telegram не настроен' };
  const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' })
  });
  return res.json();
}

async function sendRoutePhoto(chatId, caption) {
  if (!TG_TOKEN || !chatId) return false;

  const candidates = [
    { file: path.join(__dirname, 'public', 'route.jpg'), mime: 'image/jpeg' },
    { file: path.join(__dirname, 'public', 'route.jpeg'), mime: 'image/jpeg' },
    { file: path.join(__dirname, 'public', 'route.png'), mime: 'image/png' }
  ];
  const found = candidates.find(c => fs.existsSync(c.file));

  if (!found) {
    await sendTelegram(chatId, `${caption}\n\n(Фото схемы прохода можно посмотреть на сайте)`);
    return false;
  }

  try {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', caption);
    form.append(
      'photo',
      new Blob([fs.readFileSync(found.file)], { type: found.mime }),
      path.basename(found.file)
    );

    const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendPhoto`, {
      method: 'POST',
      body: form
    });
    const json = await res.json();
    if (!json.ok) console.error('sendPhoto error:', json);
    return json.ok;
  } catch (e) {
    console.error('sendRoutePhoto error:', e.message);
    return false;
  }
}

function formatBookingText(b, forClient = false) {
  const priceText = b.individualPrice ? 'Обсуждается индивидуально' : `${b.price} ₽`;

  if (forClient) {
    return (
      `✅ <b>Ваша запись на массаж подтверждена!</b>\n\n` +
      `💆 <b>Услуга:</b> ${escapeHtml(b.serviceName)} (${b.duration} мин)\n` +
      `📅 <b>Дата:</b> ${b.date}\n` +
      `⏰ <b>Время:</b> ${b.time}\n` +
      `💰 <b>Стоимость:</b> ${priceText}\n` +
      `📍 <b>Адрес:</b> ${ADDRESS}\n` +
      `👤 <b>Имя:</b> ${escapeHtml(b.clientName)}\n\n` +
      `Ниже отправляю фото, как добраться. Если планы изменятся — свяжитесь с массажистом.`
    );
  }

  return (
    `🔔 <b>Новая запись на массаж!</b>\n\n` +
    `💆 <b>Услуга:</b> ${escapeHtml(b.serviceName)} (${b.duration} мин)\n` +
    `📅 <b>Дата:</b> ${b.date}\n` +
    `⏰ <b>Время:</b> ${b.time}\n` +
    `💰 <b>Стоимость:</b> ${priceText}\n` +
    `👤 <b>Клиент:</b> ${escapeHtml(b.clientName)}\n` +
    `📞 <b>Телефон:</b> ${escapeHtml(b.phone)}\n` +
    `📝 <b>Комментарий:</b> ${escapeHtml(b.comment || '—')}\n` +
    `📍 <b>Адрес кабинета:</b> ${ADDRESS}`
  );
}

async function notifyAdminNewBooking(b) {
  await sendTelegram(TG_CHAT_ID, formatBookingText(b, false));
}

async function sendClientConfirmation(b, chatId) {
  await sendTelegram(chatId, formatBookingText(b, true));
  await sendRoutePhoto(chatId, `📍 <b>${ADDRESS}</b>\nКак добраться до кабинета массажа`);
}

async function setupWebhook(baseUrl) {
  if (!TG_TOKEN || !baseUrl) return { ok: false, reason: 'Нет токена или адреса сайта' };
  const url = `${baseUrl.replace(/\/$/, '')}/telegram-webhook`;
  const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/setWebhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url })
  });
  return res.json();
}

function authAdmin(req, res, next) {
  const pass = req.headers['x-admin-password'] || req.query.password;
  if (!pass || pass !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Неверный пароль администратора' });
  }
  next();
}

app.get('/api/services', async (req, res) => {
  const botUsername = await getBotUsername();
  res.json({
    services: SERVICES,
    address: ADDRESS,
    botUsername,
    schedule: { days: 'Пн–Сб', hours: '09:00–17:00' }
  });
});

app.get('/api/slots', async (req, res) => {
  const { date, duration } = req.query;
  const dur = Number(duration);
  if (!date || !dur) return res.status(400).json({ error: 'Укажите дату и длительность' });
  if (!isValidWorkDay(date)) {
    return res.json({ slots: [], message: 'Воскресенье — выходной. Работаем Пн–Сб с 9:00 до 17:00.' });
  }

  const { data: bookings } = await readBookings();
  const active = bookings.filter(b => b.date === date && b.status !== 'cancelled');
  const busy = active.map(b => {
    const s = timeToMin(b.time);
    return { start: s, end: s + b.duration + BUFFER_MIN };
  });

  const slots = [];
  for (let start = WORK_START_MIN; start + dur <= WORK_END_MIN; start += SLOT_STEP) {
    const end = start + dur;
    const overlap = busy.some(b => start < b.end && end + BUFFER_MIN > b.start);
    if (!overlap) slots.push(minToTime(start));
  }
  res.json({ slots });
});

app.post('/api/bookings', async (req, res) => {
  const { serviceId, date, time, clientName, phone, comment } = req.body;
  if (!serviceId || !date || !time || !clientName || !phone) {
    return res.status(400).json({ error: 'Заполните все обязательные поля' });
  }
  if (!isValidWorkDay(date)) {
    return res.status(400).json({ error: 'Воскресенье — выходной день' });
  }

  const service = SERVICES.find(s => s.id === Number(serviceId));
  if (!service) return res.status(400).json({ error: 'Услуга не найдена' });

  const startMin = timeToMin(time);
  const endMin = startMin + service.duration;
  if (startMin < WORK_START_MIN || endMin > WORK_END_MIN) {
    return res.status(400).json({ error: 'Время вне графика (09:00–17:00)' });
  }

  const { data: bookings, sha } = await readBookings();
  const hasOverlap = bookings
    .filter(b => b.date === date && b.status !== 'cancelled')
    .some(b => {
      const bStart = timeToMin(b.time);
      const bEnd = bStart + b.duration + BUFFER_MIN;
      return startMin < bEnd && endMin + BUFFER_MIN > bStart;
    });

  if (hasOverlap) {
    return res.status(409).json({ error: 'Это время уже занято, выберите другой слот' });
  }

  const newBooking = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    serviceId: service.id,
    serviceName: service.name,
    duration: service.duration,
    price: service.price,
    individualPrice: service.individual,
    date,
    time,
    clientName: clientName.trim(),
    phone: phone.trim(),
    comment: (comment || '').trim(),
    status: 'new',
    telegramChatId: null,
    createdAt: new Date().toISOString()
  };

  bookings.push(newBooking);
  await saveBookings(bookings, sha);
  await notifyAdminNewBooking(newBooking);

  const botUsername = await getBotUsername();
  const telegramConnectUrl = botUsername
    ? `https://t.me/${botUsername}?start=b_${newBooking.id}`
    : '';

  res.status(201).json({
    success: true,
    booking: newBooking,
    address: ADDRESS,
    telegramConnectUrl
  });
});

app.post('/telegram-webhook', async (req, res) => {
  res.sendStatus(200);
  try {
    const msg = req.body && req.body.message;
    if (!msg || !msg.chat || !msg.chat.id || !msg.text) return;

    const chatId = msg.chat.id;
    const text = msg.text.trim();
    const match = text.match(/^\/start(?:\s+(.+))?/);
    const payload = match && match[1] ? match[1].trim() : '';

    if (payload.startsWith('b_')) {
      const bookingId = payload.slice(2);
      const { data: bookings, sha } = await readBookings();
      const booking = bookings.find(b => b.id === bookingId);

      if (!booking) {
        await sendTelegram(chatId, '⚠️ Запись не найдена. Пожалуйста, оформите запись на сайте заново.');
        return;
      }
      if (booking.status === 'cancelled') {
        await sendTelegram(chatId, '⚠️ Эта запись была отменена.');
        return;
      }

      booking.telegramChatId = chatId;
      await saveBookings(bookings, sha);
      await sendClientConfirmation(booking, chatId);
    } else {
      await sendTelegram(
        chatId,
        `Здравствуйте! Это бот записи на лечебный массаж.\n📍 Адрес: ${ADDRESS}\nЗаписаться можно на сайте.`
      );
    }
  } catch (e) {
    console.error('Webhook error:', e.message);
  }
});

app.get('/api/admin/bookings', authAdmin, async (req, res) => {
  const { date } = req.query;
  const { data } = await readBookings();
  let list = data;
  if (date) list = list.filter(b => b.date === date);
  list.sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));

  const active = list.filter(b => b.status !== 'cancelled');
  const estimatedRevenue = active
    .filter(b => !b.individualPrice)
    .reduce((sum, b) => sum + b.price, 0);

  res.json({
    bookings: list,
    address: ADDRESS,
    summary: {
      total: list.length,
      activeCount: active.length,
      doneCount: list.filter(b => b.status === 'done').length,
      estimatedRevenue
    }
  });
});

app.patch('/api/admin/bookings/:id', authAdmin, async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  if (!['new', 'done', 'cancelled'].includes(status)) {
    return res.status(400).json({ error: 'Недопустимый статус' });
  }
  const { data: bookings, sha } = await readBookings();
  const item = bookings.find(b => b.id === id);
  if (!item) return res.status(404).json({ error: 'Запись не найдена' });

  item.status = status;
  await saveBookings(bookings, sha);
  res.json({ success: true, booking: item });
});

app.post('/api/admin/bookings/:id/resend-route', authAdmin, async (req, res) => {
  const { id } = req.params;
  const { data: bookings } = await readBookings();
  const item = bookings.find(b => b.id === id);
  if (!item) return res.status(404).json({ error: 'Запись не найдена' });
  if (!item.telegramChatId) {
    return res.status(400).json({ error: 'Клиент ещё не подключил Telegram по кнопке' });
  }
  await sendClientConfirmation(item, item.telegramChatId);
  res.json({ ok: true });
});

app.post('/api/admin/test-telegram', authAdmin, async (req, res) => {
  const result = await sendTelegram(
    TG_CHAT_ID,
    `✅ Тест уведомлений работает!\n📍 Адрес кабинета: ${ADDRESS}`
  );
  res.json(result);
});

app.post('/api/admin/set-webhook', authAdmin, async (req, res) => {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const baseUrl = (req.body && req.body.baseUrl ? req.body.baseUrl : BASE_URL || `${proto}://${host}`).replace(/\/$/, '');
  const result = await setupWebhook(baseUrl);
  res.json({ ...result, webhookUrl: `${baseUrl}/telegram-webhook` });
});

app.listen(PORT, async () => {
  console.log(`Сервер запущен на порту ${PORT}`);
  await getBotUsername();
  if (TG_TOKEN && BASE_URL) {
    setupWebhook(BASE_URL).catch(e => console.error('Auto webhook error:', e.message));
  }
});
