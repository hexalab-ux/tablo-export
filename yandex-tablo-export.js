/* Перенос визуальных закладок из Яндекс Табло в ViBoo.

   Откуда берём: Sync Data\LevelDB профиля Yandex Browser (Windows).
   Записи "tablo_tiles-dt-<устройство>" содержат protobuf-плитки:
     поле 2 — адрес, 4 — цвет плитки, 5 — название.
   Устройство и свежесть записи определяются по полю 8 (имя устройства)
   и внутреннему номеру записи LevelDB (sequence).

   Что делает: собирает актуальные плитки с каждого устройства и пишет файлы
   в формате импорта ViBoo (Настройки → Закладки → Импорт из файла).
   Профиль браузера только читается, исходные данные не изменяются.
   Сетевых запросов и телеметрии нет.

   Запуск:
     node yandex-tablo-export.js [папка LevelDB] [папка для файлов]
     node yandex-tablo-export.js --help
*/
'use strict';

const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
if (NODE_MAJOR < 12) {
    console.error('Нужен Node.js 12 или новее. Установите актуальную LTS-версию с https://nodejs.org/ и запустите снова.');
    process.exit(1);
}

const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const { spawnSync } = require('child_process');

let readSst, readVarint;
try {
    ({ readSst, readVarint } = require('./leveldb-lite.js'));
} catch (e) {
    if (e && e.code === 'MODULE_NOT_FOUND' && /leveldb-lite/.test(String(e.message))) {
        console.error('Ошибка: не найден leveldb-lite.js. Он должен лежать в одной папке с yandex-tablo-export.js.');
        process.exit(1);
    }
    throw e;
}

const SCRIPT_DIR = __dirname;
const EXPORT_FILES = {
    all: 'viboo-import-yandex-all.json',
    current: 'viboo-import-yandex-current.json'
};
const MAX_GROUP_ITEMS = 300;
const MAX_VIBOO_ITEMS = 2000;

/* ---------- LevelDB: .ldb и .log без внешних зависимостей ---------- */

function logEntries(file) {
    const buf = fs.readFileSync(file);
    const out = [];
    let i = 0, logical = [];
    while (i + 7 <= buf.length) {
        // LevelDB пишет лог блоками по 32 КБ. Если в блоке осталось меньше
        // 7 байт заголовка, остаток дополняется нулями — переходим к следующему.
        const inBlock = i % 32768;
        if (32768 - inBlock < 7) {
            i += 32768 - inBlock;
            continue;
        }
        const len = buf.readUInt16LE(i + 4);
        const type = buf[i + 6];
        if (inBlock + 7 + len > 32768) {
            i += 32768 - inBlock;
            continue;
        }
        if (i + 7 + len > buf.length) break;
        const data = buf.subarray(i + 7, i + 7 + len);
        i += 7 + len;
        if (type === 1 || type === 2) logical = [data];
        else if (type === 3 || type === 4) logical.push(data);
        else continue;
        if (type !== 1 && type !== 4) continue;
        const rec = Buffer.concat(logical);
        logical = [];
        if (rec.length < 12) continue;
        const seq = Number(rec.readBigUInt64LE(0));
        const count = rec.readUInt32LE(8);
        let p = 12;
        for (let n = 0; n < count && p < rec.length; n++) {
            const tag = rec[p++];
            const kl = readVarint(rec, p); if (!kl) break;
            p = kl.next;
            const key = rec.subarray(p, p + kl.value);
            p += kl.value;
            if (tag === 0) {
                out.push({ key, value: null, seq: seq + n, deleted: true });
                continue;
            }
            const vl = readVarint(rec, p); if (!vl) break;
            p = vl.next;
            const value = rec.subarray(p, p + vl.value);
            p += vl.value;
            out.push({ key, value, seq: seq + n, deleted: false });
        }
    }
    return out;
}

/* Читает все .ldb и .log в папке. Битый или недописанный файл не должен
   ронять весь экспорт: пропускаем его и показываем предупреждение. */
function readLevelDbEntries(dir) {
    const entries = [];
    const notes = [];
    let files = [];
    try {
        files = fs.readdirSync(dir);
    } catch (e) {
        return { entries, notes: ['Не удалось открыть папку LevelDB: ' + e.message] };
    }

    for (const name of files) {
        const full = path.join(dir, name);
        if (/\.ldb$/i.test(name)) {
            try {
                for (const e of readSst(fs.readFileSync(full))) {
                    if (e.key.length < 9) continue;
                    const userKey = e.key.subarray(0, e.key.length - 8).toString('latin1');
                    if (!userKey.startsWith('tablo_tiles-dt-')) continue;
                    const tag = e.key.readBigUInt64LE(e.key.length - 8);
                    entries.push({
                        userKey,
                        value: e.value,
                        seq: Number(tag >> 8n),
                        deleted: (tag & 0xffn) === 0n
                    });
                }
            } catch (e) {
                notes.push('Пропущен ' + name + ': ' + e.message);
            }
        } else if (/\.log$/i.test(name)) {
            try {
                for (const e of logEntries(full)) {
                    const k = e.key.toString('latin1');
                    if (!k.startsWith('tablo_tiles-dt-')) continue;
                    entries.push({ userKey: k, value: e.value, seq: e.seq, deleted: !!e.deleted });
                }
            } catch (e) {
                notes.push('Пропущен ' + name + ': ' + e.message);
            }
        }
    }
    return { entries, notes };
}

/* ---------- Protobuf плиток ---------- */

function parseMessage(buf, start, end) {
    const fields = new Map();
    let i = start;
    while (i < end) {
        const t = readVarint(buf, i);
        if (!t || !t.value) return null;
        i = t.next;
        const f = Math.floor(t.value / 8), w = t.value % 8;
        if (w === 0) {
            const v = readVarint(buf, i); if (!v) return null;
            i = v.next;
            if (!fields.has(f)) fields.set(f, []);
            fields.get(f).push({ v: v.value });
        } else if (w === 2) {
            const l = readVarint(buf, i); if (!l) return null;
            i = l.next;
            if (i + l.value > end) return null;
            const b = buf.subarray(i, i + l.value);
            if (!fields.has(f)) fields.set(f, []);
            fields.get(f).push({ b });
            i += l.value;
        } else if (w === 5) i += 4;
        else if (w === 1) i += 8;
        else return null;
    }
    return fields;
}

const SERVICES = {
    'music.yandex': 'https://music.yandex.ru/',
    'mail': 'https://mail.yandex.ru/',
    'disk': 'https://disk.yandex.ru/',
    'pogoda': 'https://yandex.ru/pogoda/',
    'translate': 'https://translate.yandex.ru/',
    'images': 'https://yandex.ru/images/',
    'video': 'https://yandex.ru/video/',
    'taxi': 'https://taxi.yandex.ru/',
    'edadeal': 'https://edadeal.ru/',
    'uslugiz': 'https://uslugi.yandex.ru/'
};

/* короткая подпись: срезаем хвост « — Описание», « | Сайт» и т. п. */
function shortTitle(t) {
    t = String(t || '').replace(/\s+/g, ' ').trim();
    const parts = t.split(/\s+[—–|·:]\s+/);
    if (parts.length > 1 && parts[0].trim().length >= 3) return parts[0].trim();
    const dash = t.split(/\s+-\s+/);
    if (dash.length > 1 && dash[0].trim().length >= 4) return dash[0].trim();
    return t;
}

function cleanLabel(s) {
    return String(s || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/* Достаём только http(s)-адреса: импорт ViBoo всё равно отбросит остальные. */
function safeHttpUrl(raw) {
    let url;
    if (/^https?:\/\//i.test(raw)) url = raw;
    else if (SERVICES[raw]) url = SERVICES[raw];
    else if (/^[a-z0-9][a-z0-9.\-]+\.[a-z]{2,}(\/|$)/i.test(raw)) url = 'https://' + raw;
    else return '';
    try {
        const u = new URL(url);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
        return u.href;
    } catch (e) {
        return '';
    }
}

function tilesFromValue(value) {
    const out = [];
    for (let i = 0; i < value.length; i++) {
        if (value[i] !== 0x0a) continue;
        const len = readVarint(value, i + 1);
        if (!len || len.value < 8 || len.value > 1200) continue;
        const start = len.next, end = start + len.value;
        if (end > value.length) continue;
        const msg = parseMessage(value, start, end);
        if (!msg) continue;
        const urlVal = msg.get(2);
        if (!urlVal || !urlVal.length) continue;
        const raw = urlVal[0].b.toString('utf8').trim();
        if (!raw) continue;
        const url = safeHttpUrl(raw);
        if (!url) continue;
        const tVal = msg.get(5);
        const title = tVal && tVal.length ? shortTitle(tVal[0].b.toString('utf8')) : '';
        if (!title) continue;
        out.push({ url, title });
    }
    return out;
}

/* ---------- Сбор последней записи на каждое устройство ---------- */

function devicesFromEntries(entries) {
    const byKey = new Map();
    for (const e of entries) {
        const base = e.userKey.split('\u0001')[0];
        const prev = byKey.get(base);
        if (!prev || e.seq > prev.seq) byKey.set(base, e);
    }

    const devices = [];
    for (const [base, e] of byKey) {
        // Tombstone: устройство/запись было удалено — старую плитку не берём.
        if (e.deleted) continue;
        let outer = null;
        try { outer = parseMessage(e.value, 0, e.value.length); } catch (err) { outer = null; }
        let devVal = '';
        try {
            if (outer && outer.get(8) && outer.get(8).length) {
                devVal = outer.get(8)[0].b.toString('utf8');
            }
        } catch (err) { devVal = ''; }
        devVal = cleanLabel(devVal) || base.slice('tablo_tiles-dt-'.length, 'tablo_tiles-dt-'.length + 10) || 'без имени';

        let tiles = [];
        try { tiles = tilesFromValue(e.value); } catch (err) { tiles = []; }
        devices.push({ key: base, name: devVal, seq: e.seq, tiles });
    }
    devices.sort((a, b) => b.seq - a.seq);
    return devices;
}

function collectDevices(dir) {
    const { entries, notes } = readLevelDbEntries(dir);
    return { devices: devicesFromEntries(entries), notes, entryCount: entries.length };
}

/* ---------- Поиск профиля ---------- */

function isDir(p) {
    try { return fs.statSync(p).isDirectory(); } catch (e) { return false; }
}

function hasDbFiles(dir) {
    try { return fs.readdirSync(dir).some(f => /\.(ldb|log)$/i.test(f)); } catch (e) { return false; }
}

function defaultUserDataDir() {
    if (process.platform !== 'win32') return null;
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(local, 'Yandex', 'YandexBrowser', 'User Data');
}

function newestMtime(dir) {
    let newest = 0;
    try {
        for (const name of fs.readdirSync(dir)) {
            if (!/\.(ldb|log)$/i.test(name)) continue;
            try {
                const st = fs.statSync(path.join(dir, name));
                if (st.mtimeMs > newest) newest = st.mtimeMs;
            } catch (e) { /* пропускаем недоступный файл */ }
        }
    } catch (e) { /* папка уже проверена через isDir */ }
    return newest;
}

function profileCandidates(userDataDir) {
    if (!isDir(userDataDir)) return [];
    let items;
    try { items = fs.readdirSync(userDataDir, { withFileTypes: true }); } catch (e) { return []; }
    const out = [];
    for (const it of items) {
        if (!it.isDirectory()) continue;
        if (it.name === 'System Profile' || it.name === 'Guest Profile') continue;
        const dir = path.join(userDataDir, it.name, 'Sync Data', 'LevelDB');
        if (!isDir(dir) || !hasDbFiles(dir)) continue;
        out.push({ name: it.name, dir, newest: newestMtime(dir) });
    }
    return out;
}

function profileNameFor(dir) {
    const base = path.basename(dir);
    const parent = path.basename(path.dirname(dir));
    if (base.toLowerCase() === 'leveldb' && parent.toLowerCase() === 'sync data') {
        return path.basename(path.dirname(path.dirname(dir))) || null;
    }
    return null;
}

/* Пользователь может передать папку LevelDB, Sync Data, профиль или User Data
   (для User Data берётся профиль Default, если он есть). */
function resolveExplicitLevelDb(input) {
    const p = path.resolve(input);
    if (!isDir(p)) throw new Error('Папка не найдена: ' + p);
    const checks = [
        p,
        path.join(p, 'LevelDB'),
        path.join(p, 'Sync Data', 'LevelDB'),
        path.join(p, 'Default', 'Sync Data', 'LevelDB')
    ];
    for (const c of checks) {
        if (isDir(c) && hasDbFiles(c)) return c;
    }
    // Папка User Data, где нет профиля Default, но есть один другой профиль.
    const profiles = profileCandidates(p);
    if (profiles.length === 1) return profiles[0].dir;
    if (profiles.length > 1) {
        throw new Error('В папке User Data несколько профилей. Укажите папку нужного профиля или его LevelDB:\n' +
            profiles.map(x => '  ' + x.dir).join('\n'));
    }
    throw new Error('В папке не найден LevelDB с файлами .ldb или .log:\n  ' + p);
}

function ask(question) {
    return new Promise(resolve => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        let answered = false;
        rl.on('SIGINT', () => {
            rl.close();
            console.log('\nОтменено.');
            process.exit(130);
        });
        rl.question(question, answer => {
            answered = true;
            rl.close();
            resolve(String(answer).trim());
        });
        rl.on('close', () => {
            if (!answered) resolve('');
        });
    });
}

async function chooseSource(opts) {
    const explicit = opts.positional[0];
    if (explicit) {
        const dir = resolveExplicitLevelDb(explicit);
        const data = collectDevices(dir);
        return { dir, profileName: profileNameFor(dir), ...data };
    }

    const userData = defaultUserDataDir();
    if (!userData) {
        throw new Error('Автопоиск профиля поддерживается только в Windows. Укажите папку LevelDB вручную:\n  node yandex-tablo-export.js "<путь к LevelDB>"');
    }
    const profiles = profileCandidates(userData);
    if (!profiles.length) {
        throw new Error(
            'Не найден профиль Яндекс Браузера.\n' +
            'Ожидалась папка: ' + userData + '\n' +
            'Проверьте, что Яндекс Браузер установлен и хотя бы раз запускался.\n' +
            'Если браузер установлен в другое место, укажите папку LevelDB:\n' +
            '  run.cmd "C:\\путь\\к\\профилю\\Sync Data\\LevelDB"'
        );
    }

    const candidates = [];
    let anyRecords = false;
    for (const p of profiles) {
        const data = collectDevices(p.dir);
        if (data.devices.length) anyRecords = true;
        if (data.devices.some(d => d.tiles.length > 0)) candidates.push({ ...p, profileName: p.name, ...data });
    }

    if (!candidates.length) {
        throw new Error(
            (anyRecords
                ? 'Записи Табло найдены, но в них не удалось извлечь ни одной плитки. Возможно, формат Яндекс Браузера изменился.'
                : 'В профилях Яндекс Браузера не найдено записей Табло.') + '\n' +
            'Проверьте папки:\n' + profiles.map(p => '  ' + p.dir).join('\n') + '\n' +
            'Табло должно хотя бы раз синхронизироваться в этом профиле.'
        );
    }

    if (candidates.length === 1) return candidates[0];

    candidates.sort((a, b) => b.newest - a.newest || a.name.localeCompare(b.name));
    if (!process.stdin.isTTY) {
        console.log('Найдено несколько профилей с Табло. Без интерактивного выбора используется самый свежий: «' + candidates[0].name + '».');
        return candidates[0];
    }

    console.log('\nНайдено несколько профилей с данными Табло:');
    candidates.forEach((p, i) => {
        console.log('  ' + (i + 1) + '. ' + p.name + ' — устройств: ' + p.devices.length +
            ', самая свежая запись: ' + p.devices[0].seq);
    });
    for (let attempt = 0; attempt < 5; attempt++) {
        const answer = await ask('Выберите профиль [1]: ');
        const idx = answer === '' ? 0 : Number(answer) - 1;
        if (Number.isInteger(idx) && idx >= 0 && idx < candidates.length) return candidates[idx];
        console.log('Нет такого номера. Введите число от 1 до ' + candidates.length + '.');
    }
    throw new Error('Профиль не выбран.');
}

/* ---------- Проверка, что браузер закрыт ---------- */

function isYandexRunning() {
    if (process.platform !== 'win32') return false;
    try {
        // stdio: 'ignore' + shell используются, чтобы не зависеть от каналов Node
        // в ограниченных окружениях; команда фиксированная, без пользовательских данных.
        const r = spawnSync('tasklist /FI "IMAGENAME eq browser.exe" /NH /FO CSV | findstr /I "browser.exe" >nul', {
            shell: true,
            stdio: 'ignore',
            timeout: 5000,
            windowsHide: true
        });
        return r.status === 0;
    } catch (e) {
        return false;
    }
}

async function ensureBrowserClosed() {
    if (!isYandexRunning()) return;
    console.log('\nЯндекс Браузер сейчас запущен.');
    console.log('Чтобы экспорт получился полным и без ошибок чтения, закройте все его окна.');
    if (!process.stdin.isTTY) {
        console.log('Продолжаю без ожидания: интерактивный ввод недоступен.');
        return;
    }
    await ask('Закройте браузер (включая значок в трее) и нажмите Enter, чтобы продолжить (Ctrl+C — отмена)... ');
    // Браузер может завершаться ещё пару секунд после закрытия окон.
    for (let i = 0; i < 20 && isYandexRunning(); i++) {
        await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (isYandexRunning()) {
        throw new Error('Яндекс Браузер всё ещё запущен. Закройте его полностью и запустите экспорт снова.');
    }
}

/* ---------- Запись результата ---------- */

function timestampForFolder(d) {
    const pad = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '_' +
        pad(d.getHours()) + '-' + pad(d.getMinutes()) + '-' + pad(d.getSeconds());
}

/* Никогда не перезаписываем прежний экспорт: при совпадении имён кладём
   новый результат в подпапку с датой и временем. */
function prepareOutputDir(requested) {
    const base = path.resolve(requested || path.join(SCRIPT_DIR, 'exports'));
    try {
        fs.mkdirSync(base, { recursive: true });
    } catch (e) {
        throw new Error('Не удалось создать папку для результатов:\n  ' + base + '\n' + e.message);
    }
    const names = [EXPORT_FILES.all, EXPORT_FILES.current];
    const hasOld = names.some(n => fs.existsSync(path.join(base, n)));
    if (!hasOld) return { dir: base, nested: false, base };

    const stamp = timestampForFolder(new Date());
    for (let i = 1; i < 1000; i++) {
        const candidate = path.join(base, 'yandex-' + stamp + (i === 1 ? '' : '-' + i));
        try {
            fs.mkdirSync(candidate);
            return { dir: candidate, nested: true, base };
        } catch (e) {
            if (e.code !== 'EEXIST') throw e;
        }
    }
    throw new Error('Не удалось подобрать свободную папку для результатов в ' + base);
}

function writeImportFile(file, list) {
    const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    const chunks = [];
    for (let i = 0; i < list.length; i += MAX_GROUP_ITEMS) {
        chunks.push(list.slice(i, i + MAX_GROUP_ITEMS));
    }
    // ViBoo режет одну группу до 300 закладок, поэтому большие списки
    // раскладываем в несколько групп. Общий лимит ViBoo — 2000 закладок.
    const groups = chunks.map((chunk, gi) => ({
        id: 'yandex-' + stamp + (chunks.length > 1 ? '-' + (gi + 1) : ''),
        name: 'Из Яндекс Табло' + (chunks.length > 1 ? ' (' + (gi + 1) + '/' + chunks.length + ')' : ''),
        items: chunk.map((t, n) => ({
            id: 'y' + stamp + 'g' + (gi + 1).toString(36) + n.toString(36),
            title: t.title,
            url: t.url,
            icon: null
        }))
    }));
    const data = {
        app: 'ViBoo',
        version: 2,
        exportedAt: new Date().toISOString(),
        groups
    };
    try {
        fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
    } catch (e) {
        throw new Error('Не удалось записать файл:\n  ' + file + '\n' + e.message);
    }
}

function mergeAllDevices(devices) {
    const all = new Map();
    for (const d of devices) {
        for (const t of d.tiles) if (!all.has(t.url)) all.set(t.url, t);
    }
    return [...all.values()];
}

/* ---------- CLI ---------- */

function printHelp() {
    console.log([
        'ViBoo — экспорт визуальных закладок из Яндекс Табло',
        '',
        'Использование:',
        '  run.cmd',
        '  run.cmd "<папка LevelDB>" ["<папка для файлов>"]',
        '',
        'Без аргументов скрипт сам ищет профили Яндекс Браузера в стандартной папке Windows.',
        'Обычно достаточно дважды щёлкнуть run.cmd.',
        '',
        'Результат: JSON-файлы для импорта в ViBoo в папке exports рядом со скриптом.',
        'Подробности и ограничения — в README.md.',
        '',
        'Дополнительно:',
        '  --no-browser-check   не проверять, запущен ли Яндекс Браузер (не рекомендуется)',
        '  -h, --help           эта справка'
    ].join('\n'));
}

function parseArgs(argv) {
    const opts = { help: false, noBrowserCheck: false, positional: [] };
    for (const a of argv) {
        if (a === '--help' || a === '-h' || a === '/?') opts.help = true;
        else if (a === '--no-browser-check') opts.noBrowserCheck = true;
        else opts.positional.push(a);
    }
    if (opts.positional.length > 2) {
        throw new Error('Слишком много аргументов. Используйте:\n  run.cmd "<папка LevelDB>" ["<папка для файлов>"]');
    }
    return opts;
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        printHelp();
        return;
    }

    if (!opts.noBrowserCheck) await ensureBrowserClosed();

    const src = await chooseSource(opts);
    const devices = src.devices;
    if (!devices.length) {
        throw new Error(
            'В выбранной папке не найдено ни одной записи Табло.\n' +
            'Папка: ' + src.dir + '\n' +
            'Убедитесь, что это профиль Яндекс Браузера, где Табло синхронизировалось.'
        );
    }

    console.log('\nПрофиль: ' + (src.profileName || 'указан вручную'));
    console.log('Папка LevelDB: ' + src.dir);
    if (src.notes && src.notes.length) {
        console.log('Предупреждения при чтении:');
        for (const n of src.notes) console.log('  ' + n);
    }
    console.log('Устройств с Табло: ' + devices.length);
    for (const d of devices) {
        console.log('  seq=' + String(d.seq).padEnd(9) + d.name.padEnd(24) + 'плиток: ' + d.tiles.length);
    }

    const allList = mergeAllDevices(devices);
    if (!allList.length) {
        throw new Error(
            'Записи Табло найдены, но ни в одной из них не удалось извлечь плитки.\n' +
            'Возможно, Яндекс Браузер изменил формат данных или плитки пусты.'
        );
    }

    const latest = devices[0];
    const currentDevice = latest.tiles.length ? latest : devices.find(d => d.tiles.length > 0);
    const currentList = currentDevice ? currentDevice.tiles : [];
    if (latest.tiles.length === 0 && currentDevice) {
        console.log('\nУ самой свежей записи нет плиток; для файла current взято устройство «' + currentDevice.name + '».');
    }

    const out = prepareOutputDir(opts.positional[1]);
    if (out.nested) {
        console.log('\nВ папке ' + out.base + ' уже есть экспорт, поэтому новые файлы сохранены в отдельную папку:');
        console.log('  ' + out.dir);
    }

    const allPath = path.join(out.dir, EXPORT_FILES.all);
    writeImportFile(allPath, allList);
    let currentPath = null;
    if (currentList.length) {
        currentPath = path.join(out.dir, EXPORT_FILES.current);
        writeImportFile(currentPath, currentList);
    }

    console.log('\nГотово. Файлы для импорта в ViBoo (Настройки → Закладки → Импорт из файла…):');
    const groupCount = n => Math.ceil(n / MAX_GROUP_ITEMS);
    console.log('  все устройства: ' + allPath + ' — закладок: ' + allList.length +
        (allList.length > MAX_GROUP_ITEMS ? ' (групп: ' + groupCount(allList.length) + ')' : ''));
    if (currentPath) {
        console.log('  последнее устройство: ' + currentPath + ' — закладок: ' + currentList.length +
            (currentList.length > MAX_GROUP_ITEMS ? ' (групп: ' + groupCount(currentList.length) + ')' : ''));
    } else {
        console.log('  файл current не создан: плиток нет.');
    }
    if (allList.length > MAX_VIBOO_ITEMS) {
        console.log('\nВнимание: ViBoo принимает не более ' + MAX_VIBOO_ITEMS + ' закладок. В экспорте ' +
            allList.length + '; при импорте в ViBoo попадут только первые ' + MAX_VIBOO_ITEMS +
            '. Если добавлять их к уже имеющимся закладкам, лимит ' + MAX_VIBOO_ITEMS + ' считается вместе с ними.');
    } else if (allList.length > MAX_GROUP_ITEMS) {
        console.log('\nЗакладок больше ' + MAX_GROUP_ITEMS + ', поэтому они разложены на несколько групп — ViBoo импортирует их полностью.');
    }
    if (allList.length !== currentList.length && currentPath) {
        console.log('\nДля переноса на новое устройство обычно подходит файл «все устройства»: в нём есть плитки со всех синхронизированных устройств.');
    }
    console.log('\nФайлы содержат ваши ссылки и названия плиток. Не отправляйте их посторонним.');
}

main().catch(err => {
    console.error('\nОшибка: ' + (err && err.message ? err.message : String(err)));
    if (process.env.VIBOO_DEBUG) console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
});
