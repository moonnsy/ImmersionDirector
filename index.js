import { extension_settings } from "../../../extensions.js";
import { eventSource, event_types, generateRaw, saveSettingsDebounced } from "../../../../script.js";
import { getContext } from "../../../st-context.js";

const extensionName = "immersion_director";
const extensionFolderPath = `scripts/extensions/third-party/ImmersionDirector`;

console.log("[ImmersionDirector] Loading v4.0...");
let _lastGcpHtml = '';
let _idInterceptorFiredForCurrentMsg = false;
let _idGenerationHandled = false;
let _idFirstResponseReceived = false;

// --- CORE ---

function getSettings() {
    const context = getContext();
    const chatId = context.groupId ? `group_${context.groupId}` : (context.characterId ? `char_${context.characterId}` : 'default');
    if (!extension_settings[extensionName]) {
        extension_settings[extensionName] = { chats: {}, api: { source: 'tavern', profile: '' }, groupPanelEnabled: false, theme: 'blue', eyeSize: 'small', gcpPosition: 'bottom', gcpFabPos: {x:20, y:100} };
    }
    if (!extension_settings[extensionName].chats[chatId]) {
        extension_settings[extensionName].chats[chatId] = { activePresence: [], autoParse: false, autoParseInterval: 5, jointActive: [], migratedLegacy: false, forceLegacyUpTo: 0, sceneSummaries: [], autoSummary: false, summaryMode: 'separate', currentSummary: '' };
    }
    const c = extension_settings[extensionName].chats[chatId];
    if (!c.activePresence) c.activePresence = [];
    if (!c.sceneSummaries) c.sceneSummaries = [];
    if (c.currentSummary === undefined) c.currentSummary = '';
    if (!c.summaryMode) c.summaryMode = 'separate';
    return c;
}

function saveSettings() {
    try {
        saveSettingsDebounced();
    } catch(e) {
        console.error('[ID] Error saving settings', e);
    }
}

function getActiveCharacters() {
    const context = getContext();
    const chars = new Set();
    if (context.name1) chars.add(context.name1);
    if (context.groupId) {
        // group.members в Таверне — массив avatar-файлов, резолвим имена
        const members = context.group?.members;
        const allChars = context.characters || [];
        if (members && Array.isArray(members)) {
            members.forEach(m => {
                if (typeof m === 'string') {
                    const found = allChars.find(c => c.avatar === m);
                    if (found) chars.add(found.name);
                } else if (m && m.name) {
                    chars.add(m.name);
                }
            });
        }
        // Фолбэк: если не нашли через members, ищем через groups
        if (chars.size <= 1 && context.groups) {
            const grp = context.groups.find(g => g.id === context.groupId);
            if (grp?.members) {
                grp.members.forEach(av => {
                    const found = allChars.find(c => c.avatar === av);
                    if (found) chars.add(found.name);
                });
            }
        }
    } else if (context.characterId && context.name2) {
        chars.add(context.name2);
    }
    // Фолбэк: ищем по истории чата
    if (chars.size <= 1 && context.chat && Array.isArray(context.chat)) {
        context.chat.slice(-50).forEach(msg => {
            if (msg.name && msg.name !== context.name1 && !msg.is_system) chars.add(msg.name);
        });
    }
    return Array.from(chars).filter(Boolean);
}

// Ищет персонажа по имени через группу (members → avatar), чтобы не путать дубли имён
function findGroupChar(name, ctx) {
    ctx = ctx || getContext();
    const chars = ctx.characters || [];
    if (ctx.groupId) {
        const grp = ctx.group || (ctx.groups || []).find(g => g.id === ctx.groupId);
        if (grp && grp.members) {
            for (const av of grp.members) {
                const char = chars.find(c => c.avatar === av);
                if (char && char.name === name) return char;
            }
        }
    }
    return chars.find(c => c.name === name) || null;
}

function getCharAvatarUrl(name) {
    const ctx = getContext();
    if (name === ctx.name1) {
        let av = $('.mes[is_user="true"] .avatar img').last().attr('src');
        if (av) return av;
        try {
            if (Array.isArray(window.personas)) {
                const p = window.personas.find(x => x.name === name);
                if (p && p.avatar) return p.avatar.includes('/') || p.avatar.includes('?') ? p.avatar : `/thumbnail?type=persona&file=${encodeURIComponent(p.avatar)}`;
            }
            const stSettings = JSON.parse(localStorage.getItem('settings') || '{}');
            const personae = stSettings.personas || stSettings.personae || [];
            if (Array.isArray(personae)) {
                const p = personae.find(x => x.name === name);
                if (p && p.avatar) return p.avatar.includes('/') || p.avatar.includes('?') ? p.avatar : `/thumbnail?type=persona&file=${encodeURIComponent(p.avatar)}`;
            }
            let pAv = stSettings.persona_avatar || stSettings.user_avatar;
            if (pAv) {
                if (pAv.includes('/') || pAv.includes('?')) return pAv;
                return `/thumbnail?type=persona&file=${encodeURIComponent(pAv)}`;
            }
        } catch(e) {}
        const domImg = $('img').filter(function() {
            const src = $(this).attr('src') || '';
            if (src.includes('undefined')) return false;
            // Разрешаем user-default.png, так как это валидная аватарка
            return src.includes('type=persona') || src.includes('User Avatars') || src.includes('User%20Avatars') || src.includes('/user/images/') || src.includes('user_avatar');
        }).first().attr('src');
        if (domImg) return domImg;
        return `/thumbnail?type=persona&file=${encodeURIComponent(name)}.png`;
    }
    const chars = ctx.characters || [];
    
    // 1. Поиск персонажа в текущей группе
    if (ctx.groupId) {
        const grp = ctx.group || (ctx.groups || []).find(g => g.id === ctx.groupId);
        if (grp && grp.members) {
            for (const av of grp.members) {
                const char = chars.find(c => c.avatar === av);
                if (char && char.name === name) {
                    return `/thumbnail?type=avatar&file=${encodeURIComponent(char.avatar)}`;
                }
            }
        }
    }
    
    // 2. Поиск в 1х1 чате
    if (!ctx.groupId && ctx.characterId) {
        const mainChar = chars.find(c => c.avatar === ctx.characterId);
        if (mainChar && mainChar.name === name) {
            return `/thumbnail?type=avatar&file=${encodeURIComponent(mainChar.avatar)}`;
        }
    }

    // 3. Поиск по DOM (последнее сообщение от этого имени)
    const domAv = $('.mes').filter(function() { return ($(this).attr('ch_name') || $(this).find('.ch_name').text().trim()) === name; }).last().find('.avatar img').attr('src');
    if (domAv && !domAv.includes('ai4.png')) return domAv;
    
    // 4. Фолбэк на первого попавшегося с таким именем
    const char = chars.find(c => c.name === name);
    if (char && char.avatar) return `/thumbnail?type=avatar&file=${encodeURIComponent(char.avatar)}`;
    return '/img/ai4.png';
}

function isCharMuted(name) {
    const context = getContext();
    if (!context.groupId) return false;
    const allChars = context.characters || [];
    const char = allChars.find(c => c.name === name);
    if (!char) return false;
    // disabled_members хранит avatar-файлы замьюченных
    const group = context.group || (context.groups || []).find(g => g.id === context.groupId);
    if (!group || !group.disabled_members) return false;
    return group.disabled_members.includes(char.avatar);
}

function updateJointExtensionPrompt() {
    const s = getSettings();
    const ja = s.jointActive || [];
    if (ja.length === 2) {
        const ctx = getContext();
        const c1 = findGroupChar(ja[0], ctx);
        const c2 = findGroupChar(ja[1], ctx);
        let lp = `System Note: This is not a standard character. This is a structural entity functioning as an omniscient scene director.\nCore directives:\n1. Scan the prompt and chat history to identify all characters currently present in the scene.\n2. Utilize all available Lorebook/World Info entries for the identified characters to ensure accurate representation.\n3. Generate actions, thoughts, and dialogue for ALL active characters, not just one.\n4. Maintain the unique personalities, goals, and interpersonal dynamics of each character as defined in their lore.\n5. All characters in the current scene hold equal narrative weight. Do not center the response on a single NPC unless logically required by the immediate situation.\n\nYour answer should be ordinary and not break the Sillytavern parser. Don't use headlines in the form of character names. Write like a regular multi-character.\n\n[Active characters context]\n`;
        if (c1) lp += `[${ja[0]}'s card]\nDescription: ${c1.description || ''}\nPersonality: ${c1.personality || ''}\n`;
        if (c2) lp += `[${ja[1]}'s card]\nDescription: ${c2.description || ''}\nPersonality: ${c2.personality || ''}\n`;
        try { window.SillyTavern?.getContext()?.setExtensionPrompt?.('id_joint_response', lp, 1, 0); } catch(e) {}
    } else {
        try { window.SillyTavern?.getContext()?.setExtensionPrompt?.('id_joint_response', '', 1, 0); } catch(e) {}
    }
}

// --- UI INJECTION ---

function updateChatUI() {
    const settings = getSettings();
    const context = getContext();
    const isGroup = !!context.groupId;
    
    $('.mes').each(function() {
        const mesBlock = $(this);
        const name = mesBlock.attr('ch_name') || mesBlock.find('.ch_name').text().trim();
        if (!name) return;

        // Восстановление pb, если ST перезаписал внутренности
        let pb = mesBlock.find('.id-presence-block');
        
        if (!isGroup) {
            if (pb.length) pb.remove();
        } else {
            // Если ST удалил элемент (length === 0) или он оторван от DOM (pb.parent().length === 0)
            if (pb.length === 0 || pb.parent().length === 0) {
                pb.remove(); // На всякий случай очищаем старый объект
                pb = $('<div class="id-presence-block" style="display:inline-flex; align-items:center; gap:2px; margin-left:10px; cursor:pointer; user-select:none; pointer-events:all !important; z-index:9999; position:relative;"></div>');
                const nameEl = mesBlock.find('.ch_name').first();
                if (nameEl.length) nameEl.after(pb);
            }
            
            const mesId = mesBlock.attr('mesid');
            const msg = context.chat?.[mesId];
            
            if (msg && msg.extra?.id_legacy) {
                const html = '<span style="font-size:10px; color:var(--id-text-muted);"><i class="fa-solid fa-globe"></i> Все (Старое)</span>';
                if (pb.data('id-html') !== html) {
                    pb.html(html);
                    pb.data('id-html', html);
                }
            } else if (msg && msg.extra?.id_presence) {
                let html = '<div style="display:flex; align-items:center;"><i class="fa-solid fa-eye" style="font-size:10px; color:var(--id-text-muted); margin-right:4px;" title="Присутствие"></i>';
                const activeChars = getActiveCharacters();
                const eyeSizeSetting = extension_settings[extensionName]?.eyeSize || 'small';
                const eyeSizePx = eyeSizeSetting === 'large' ? 32 : (eyeSizeSetting === 'medium' ? 24 : 16);
                html += '<div style="display:inline-flex; align-items:center; gap:2px; max-width:180px; overflow-x:auto; scrollbar-width:none; padding-bottom:1px; flex-wrap:nowrap;" class="id-presence-av-container">';
                activeChars.forEach(char => {
                    const isPresent = msg.extra.id_presence.includes(char);
                    const opacity = isPresent ? '1' : '0.3';
                    const filter = isPresent ? 'none' : 'grayscale(100%)';
                    html += `<img src="${getCharAvatarUrl(char)}" class="id-presence-av" data-char="${char}" title="${char} (${isPresent ? 'Слышит' : 'Не слышит'})" style="width:${eyeSizePx}px; height:${eyeSizePx}px; min-width:${eyeSizePx}px; border-radius:50%; object-fit:cover; border:1px solid var(--id-border); opacity:${opacity}; filter:${filter}; cursor:pointer; margin-right:2px; transition:all 0.2s; flex-shrink:0;">`;
                });
                html += '</div></div>';
                const currentData = pb.data('id-html');
                if (currentData !== html) {
                    const container = pb.find('.id-presence-av-container');
                    const scrollLeft = container.length ? container.scrollLeft() : 0;
                    pb.html(html);
                    pb.data('id-html', html);
                    if (scrollLeft > 0) {
                        pb.find('.id-presence-av-container').scrollLeft(scrollLeft);
                    }
                }
            } else if (msg) {
                const html = '<span style="font-size:10px; color:var(--id-text-muted);"><i class="fa-solid fa-globe"></i> Все</span>';
                if (pb.data('id-html') !== html) {
                    pb.html(html);
                    pb.data('id-html', html);
                }
            } else {
                if (pb.data('id-html') !== '') {
                    pb.empty();
                    pb.data('id-html', '');
                }
            }
        }

        // Joint Avatar (Group or Split)
        if (name.includes(' & ')) {
            const avatar = mesBlock.find('.avatar').first();
            if (avatar.length && !avatar.hasClass('id-split-avatar')) {
                avatar.addClass('id-split-avatar');
                const names = name.split(' & ');
                const c1 = findGroupChar(names[0].trim(), context);
                const c2 = findGroupChar(names[1].trim(), context);
                if (c1 && c2) {
                    avatar.empty().css({'position':'relative','overflow':'hidden','border-radius':'50%'});
                    const getUrl = (c) => c.avatar ? `/thumbnail?type=avatar&file=${encodeURIComponent(c.avatar)}` : 'img/fluffSrc.png';
                    avatar.append(`<img src="${getUrl(c1)}" style="position:absolute; top:0; left:0; width:100%; height:100%; object-fit:cover; clip-path: polygon(0 0, 50% 0, 50% 100%, 0 100%);">`);
                    avatar.append(`<img src="${getUrl(c2)}" style="position:absolute; top:0; left:0; width:100%; height:100%; object-fit:cover; clip-path: polygon(50% 0, 100% 0, 100% 100%, 50% 100%);">`);
                }
            }
        }
    });
}

function tagMessagesWithState() {
    const ctx = getContext();
    if (!ctx.chat || !ctx.groupId) return;
    const s = getSettings();
    let changed = false;

    // Принудительная пометка legacy из extension_settings (переживает перезагрузку)
    if (s.forceLegacyUpTo && s.forceLegacyUpTo > 0) {
        const limit = Math.min(s.forceLegacyUpTo, ctx.chat.length);
        for (let i = 0; i < limit; i++) {
            const m = ctx.chat[i];
            m.extra = m.extra || {};
            if (!m.extra.id_legacy) {
                delete m.extra.id_presence;
                m.extra.id_legacy = true;
                changed = true;
            }
        }
    }

    // Миграция старых сообщений: помечаем все сообщения без присутствия как "старые" (legacy),
    // чтобы они не перезаписывались текущим состоянием и были видны всем.
    if (!s.migratedLegacy) {
        ctx.chat.forEach(m => {
            m.extra = m.extra || {};
            if (m.extra.id_presence === undefined && !m.extra.id_legacy) {
                m.extra.id_legacy = true;
                changed = true;
            }
        });
        s.migratedLegacy = true;
        changed = true;
    }

    ctx.chat.forEach(m => {
        m.extra = m.extra || {};
        if (m.extra.id_legacy) return; // Пропускаем старые сообщения
        
        if (!m.extra.id_presence) {
            const author = m.name;
            if (m.is_user) {
                m.extra.id_presence = [...s.activePresence];
            } else {
                let isPresent = false;
                if (author.includes(' & ')) {
                    const names = author.split(' & ').map(x => x.trim());
                    if (names.some(n => s.activePresence.includes(n))) isPresent = true;
                } else if (s.activePresence.includes(author)) {
                    isPresent = true;
                }

                if (isPresent) {
                    m.extra.id_presence = [...s.activePresence];
                } else {
                    if (author.includes(' & ')) {
                        m.extra.id_presence = author.split(' & ').map(x => x.trim());
                    } else {
                        m.extra.id_presence = [author];
                    }
                }
            }
            changed = true;
        }
    });
    if (changed) {
        try { getContext().saveChat(); } catch(e) { console.error('[ID] saveChat error:', e); }
    }
}

function updateFabOrientation(panel) {
    if (panel.data('pos') !== 'fab') return;
    const left = parseInt(panel.css('left')) || 0;
    const top = parseInt(panel.css('top')) || 0;
    const winW = window.innerWidth;
    const winH = window.innerHeight;
    
    panel.removeClass('fab-align-left fab-align-right fab-align-top fab-align-bottom');
    
    if (left > winW / 2) panel.addClass('fab-align-right');
    else panel.addClass('fab-align-left');
    
    if (top > winH * 0.7) panel.addClass('fab-align-top');
    else panel.addClass('fab-align-bottom');
}

function setupGcpInteractions(pos) {
    const s = extension_settings[extensionName];
    const panel = $('#id-group-control-panel');
    
    if (pos === 'fab') {
        panel.off('pointerdown.fabdrag');
        panel.on('pointerdown.fabdrag', '#id-gcp-toggle', function(e) {
            // Prevent interference with long press
            let startX = e.pageX || (e.originalEvent && e.originalEvent.touches ? e.originalEvent.touches[0].pageX : 0);
            let startY = e.pageY || (e.originalEvent && e.originalEvent.touches ? e.originalEvent.touches[0].pageY : 0);
            
            let initialLeft = parseInt(panel.css('left')) || 0;
            let initialTop = parseInt(panel.css('top')) || 0;
            
            $(document).on('pointermove.fab touchmove.fab', function(moveEvent) {
                let currentX = moveEvent.pageX || (moveEvent.originalEvent && moveEvent.originalEvent.touches ? moveEvent.originalEvent.touches[0].pageX : 0);
                let currentY = moveEvent.pageY || (moveEvent.originalEvent && moveEvent.originalEvent.touches ? moveEvent.originalEvent.touches[0].pageY : 0);
                
                const dx = currentX - startX;
                const dy = currentY - startY;
                if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
                    panel.data('isDragging', true);
                    if (window._idGcpLpTimer) clearTimeout(window._idGcpLpTimer);
                    panel.css({ left: (initialLeft + dx) + 'px', top: (initialTop + dy) + 'px', right: 'auto', bottom: 'auto' });
                }
            });
            
            $(document).on('pointerup.fab pointercancel.fab touchend.fab', function() {
                $(document).off('.fab');
                if (panel.data('isDragging')) {
                    const finalLeft = parseInt(panel.css('left')) || 20;
                    const finalTop = parseInt(panel.css('top')) || Math.round(window.innerHeight / 2);
                    localStorage.setItem('id_gcp_fab_pos', JSON.stringify({ left: finalLeft, top: finalTop }));
                    updateFabOrientation(panel);
                    setTimeout(() => panel.data('isDragging', false), 100);
                }
            });
        });
    }
}

function renderGroupControlPanel() {
    const s = extension_settings[extensionName];
    if (!s?.groupPanelEnabled) { $('#id-group-control-panel').remove(); return; }
    const context = getContext();
    if (!context.groupId) { $('#id-group-control-panel').remove(); return; }

    const pos = s.gcpPosition || 'bottom';
    // Режим "В кнопке отправки" — панель не нужна, всё через долгое нажатие на send
    if (pos === 'sendpress') { $('#id-group-control-panel').remove(); return; }
    const activeChars = getActiveCharacters().filter(c => c !== context.name1);
    if (activeChars.length === 0) { $('#id-group-control-panel').hide(); return; }

    let panel = $('#id-group-control-panel');
    if (panel.length === 0 || panel.data('pos') !== pos) {
        $('#id-group-control-panel').remove();

        if (pos === 'bottom' || pos === 'left' || pos === 'right') {
            let anchor = $('#send_form');
            if (!anchor.length) anchor = $('#send_but_wrapper');
            if (anchor.length) {
                anchor.before(`<div id="id-group-control-panel" data-pos="${pos}"></div>`);
            }
        } else if (pos === 'fab') {
            const winW = window.innerWidth;
            const winH = window.innerHeight;
            
            let sPos = { left: 20, top: Math.round(winH / 2) };
            try { const st = localStorage.getItem('id_gcp_fab_pos'); if (st) sPos = JSON.parse(st); } catch(e){}
            
            let fabX = sPos.left;
            let fabY = sPos.top;
            
            // Защита от улета за экран (особенно на мобильных)
            if (fabX > winW - 60) fabX = 20;
            if (fabY > winH - 60) fabY = Math.round(winH / 2);
            if (fabX < 0) fabX = 10;
            if (fabY < 0) fabY = 10;
            $('body').append(`<div id="id-group-control-panel" class="id-gcp-fab" style="top:${fabY}px; left:${fabX}px;" data-pos="fab"></div>`);
        }
        panel = $('#id-group-control-panel');
        if (pos === 'fab') updateFabOrientation(panel);
        setupGcpInteractions(pos);
    }
    
    panel.show();
    const isOpen = panel.hasClass('id-gcp-open');
    const chatSettings = getSettings();
    const ja = chatSettings.jointActive || [];

    let toggleHtml = '<div id="id-gcp-toggle" ondragstart="return false;" style="user-select:none; -webkit-user-drag:none; -webkit-touch-callout:none;">';
    activeChars.slice(0, 2).forEach((char, i) => {
        toggleHtml += `<img src="${getCharAvatarUrl(char)}" class="id-gcp-stack-av" style="z-index:${10 - i}; margin-left:${i === 0 ? 0 : -8}px; pointer-events:none; user-select:none; -webkit-user-drag:none;" alt="${char}" draggable="false" ondragstart="return false;">`;
    });
    if (activeChars.length > 2) toggleHtml += `<span class="id-gcp-more" style="pointer-events:none; user-select:none;">+${activeChars.length - 2}</span>`;
    toggleHtml += `<i class="fa-solid fa-chevron-${isOpen ? 'down' : 'up'} id-gcp-chevron" style="pointer-events:none; user-select:none;"></i></div>`;

    let contentHtml = `<div id="id-gcp-content" class="${isOpen ? 'id-gcp-open' : ''}">`;
    contentHtml += `<div class="id-gcp-char-list" style="max-height: 115px; overflow-y: auto; overflow-x: hidden;">`;
    activeChars.forEach(char => {
        const m = isCharMuted(char), j = ja.includes(char);
        contentHtml += `<div class="id-gcp-char ${m ? 'id-gcp-muted' : ''} ${j ? 'id-gcp-joint-active' : ''}" data-name="${char}">`;
        contentHtml += `<img class="id-gcp-avatar" src="${getCharAvatarUrl(char)}" alt="${char}">`;
        contentHtml += `<span class="id-gcp-name">${char}</span><div class="id-gcp-actions">`;
        contentHtml += `<i class="fa-solid fa-play id-gcp-trigger" title="Ответить"></i>`;
        contentHtml += `<i class="fa-solid ${m ? 'fa-eye-slash' : 'fa-eye'} id-gcp-mute" title="${m ? 'Вкл' : 'Мьют'}"></i>`;
        contentHtml += `<i class="fa-solid fa-link id-gcp-joint ${j ? 'id-gcp-joint-on' : ''}" title="Связать"></i>`;
        contentHtml += `</div></div>`;
    });
    contentHtml += `</div>`;
    if (ja.length === 2) contentHtml += `<div class="id-gcp-joint-label"><i class="fa-solid fa-link"></i> ${ja[0]} & ${ja[1]}</div>`;
    contentHtml += '</div>';

    const newHtml = toggleHtml + contentHtml;
    // Используем простой хеш или data-атрибут, чтобы не сравнивать сырой HTML (который браузер переформатирует)
    const currentHtmlStr = panel.data('last-html-content') || '';
    if (currentHtmlStr !== newHtml) {
        const charList = panel.find('.id-gcp-char-list');
        const st = charList.length ? charList.scrollTop() : 0;
        panel.html(newHtml);
        panel.data('last-html-content', newHtml);
        if (st > 0) panel.find('.id-gcp-char-list').scrollTop(st);
    }
}

// --- API & PROFILES ---

function toggleApiSettingsUI() {
    const api = extension_settings[extensionName].api || { source: 'tavern' };
    $('#id-api-source').val(api.source);
    if (api.source === 'profile') {
        $('#id-profile-settings').show();
        refreshProfilesUI();
    } else {
        $('#id-profile-settings').hide();
    }
}

function refreshProfilesUI() {
    const select = $('#id-api-profile');
    if (!select.length) return;
    select.empty();
    const stCtx = window.SillyTavern?.getContext?.() || {};
    const profiles = stCtx.extensionSettings?.connectionManager?.profiles ?? [];
    if (profiles.length === 0) {
        select.append($('<option>', { value: '', text: '-- Нет профилей --' }));
    } else {
        profiles.forEach(p => select.append($('<option>', { value: p.name, text: p.name })));
    }
    const current = extension_settings[extensionName].api?.profile;
    if (current) select.val(current);
}

async function fetchFromLLM(prompt) {
    const api = extension_settings[extensionName].api || { source: 'tavern' };
    if (api.source === 'tavern') return await generateRaw({ prompt, quietToLoud: true });
    
    const stCtx = window.SillyTavern?.getContext?.() || {};
    const profiles = stCtx.extensionSettings?.connectionManager?.profiles ?? [];
    const p = profiles.find(x => x.name === api.profile);
    if (!p) throw new Error(`Профиль '${api.profile}' не найден.`);
    
    const headers = (typeof stCtx.getRequestHeaders === 'function') ? stCtx.getRequestHeaders() : {'Content-Type':'application/json'};
    const cc_source = p.api || 'openai';
    
    let generate_data = {
        'messages': [{role:'user', content:prompt}],
        'model': p.model,
        'temperature': 0.5,
        'stream': false,
        'chat_completion_source': cc_source,
        'max_tokens': 2000
    };

    if (cc_source === 'vertexai') {
        generate_data['vertexai_region'] = p['api-url'];
        const ccSettings = stCtx.chatCompletionSettings || {};
        if (ccSettings.vertexai_auth_mode) generate_data['vertexai_auth_mode'] = ccSettings.vertexai_auth_mode;
        if (ccSettings.vertexai_express_project_id) generate_data['vertexai_express_project_id'] = ccSettings.vertexai_express_project_id;
    } else if (cc_source === 'custom') {
        generate_data['custom_url'] = p['api-url'];
        const ccSettings = stCtx.chatCompletionSettings || {};
        if (ccSettings.custom_prompt_post_processing) generate_data['custom_prompt_post_processing'] = ccSettings.custom_prompt_post_processing;
        if (ccSettings.custom_include_body) generate_data['custom_include_body'] = ccSettings.custom_include_body;
        if (ccSettings.custom_exclude_body) generate_data['custom_exclude_body'] = ccSettings.custom_exclude_body;
        if (ccSettings.custom_include_headers) generate_data['custom_include_headers'] = ccSettings.custom_include_headers;
    } else if (cc_source === 'zai') {
        generate_data['zai_endpoint'] = p['api-url'];
    }

    const res = await fetch('/api/backends/chat-completions/generate', { 
        method: 'POST', 
        body: JSON.stringify(generate_data), 
        headers: headers
    });
    const d = await res.json();
    if (d.error) throw new Error(d.error.message || JSON.stringify(d.error));
    return typeof d.content === 'string' ? d.content : (d.content?.[0]?.text || d.choices?.[0]?.message?.content || '');
}

async function testConnection() {
    toastr.info('Проверка подключения...', 'Immersion Director');
    try { 
        const r = await fetchFromLLM("Test connection. Return 'OK'"); 
        toastr.success('Подключение успешно!', 'Immersion Director');
    } catch (e) { toastr.error('Ошибка: ' + e.message, 'Immersion Director'); }
}

async function runLlmParser() {
    const ctx = getContext(); if (!ctx.chat?.length || !ctx.groupId) return;
    const btn = document.getElementById('id-force-sync-btn'), old = btn.innerText; btn.innerText = "Анализирую..."; btn.disabled = true;
    const s = getSettings();
    const chars = getActiveCharacters().join(', ');
    const prompt = `[System note: presence-parser]\nAnalyze the recent chat log and determine which characters are CURRENTLY physically present in the main active scene. Characters who have left the room or are asleep/unconscious should not be included.\n\nAvailable characters: ${chars}\n\nReturn ONLY valid JSON in this exact format:\n{"present":["Name1", "Name2"]}\n\nChat log:\n${ctx.chat.slice(-10).map(m => `${m.name}: ${m.mes}`).join('\n')}`;
    try {
        const res = await fetchFromLLM(prompt);
        const match = res.match(/\{[\s\S]*\}/);
        if (match) {
            const p = JSON.parse(match[0]);
            if (p.present && Array.isArray(p.present)) {
                s.activePresence = p.present;
                saveSettings(); renderModalContent(); updateChatUI();
                toastr.success('Присутствие обновлено', 'Immersion Director');
            }
        }
    } catch (e) { console.error("[ID] Parser error:", e); toastr.error('Ошибка парсера', 'Immersion Director'); }
    btn.innerText = old; btn.disabled = false;
}
// --- SCENE SUMMARY ---

async function generateSceneSummary(messageIndex, force = false) {
    const ctx = getContext();
    const s = getSettings();
    if (!ctx.groupId || (!s.autoSummary && !force)) return;
    
    const msg = ctx.chat?.[messageIndex];
    if (!msg || msg.is_system) return;
    
    // Берём последние 15 сообщений для контекста сводки
    const recentMsgs = ctx.chat.slice(Math.max(0, messageIndex - 14), messageIndex + 1);
    const chatSnippet = recentMsgs.map(m => `${m.name}: ${(m.mes || '')}`).join('\n\n');
    
    // Собираем информацию о присутствии
    const allChars = getActiveCharacters().filter(c => c !== ctx.name1);
    const presentChars = allChars.filter(c => s.activePresence.includes(c));
    const absentChars = allChars.filter(c => !s.activePresence.includes(c));
    
    const prompt = `[System: scene-summary-generator]
Write a brief summary of where each character currently is and what they are doing. This summary will be used to inform characters who were NOT present about the current state of the world.

CHARACTERS IN THE CURRENT SCENE: ${presentChars.length > 0 ? presentChars.join(', ') : 'none'}
CHARACTERS NOT IN THE CURRENT SCENE: ${absentChars.length > 0 ? absentChars.join(', ') : 'none'}

Rules:
- For EACH character listed above (both present AND absent), write where they are and what they are doing in 1 short sentence.
- For characters in the scene: base this on the recent messages below.
- For absent characters: if the chat history mentions where they went or what they were doing before leaving, include that. If unknown, write "location unknown" or "last seen: [place]".
- Format: "CharName — location, brief activity." One line per character.
- DO NOT include specific dialogue, secret thoughts, or hidden plot details.
- Write in the same language as the chat messages.

Recent messages:
${chatSnippet}

Summary:`;

    try {
        const result = await fetchFromLLM(prompt);
        const summary = (result || '').trim();
        if (summary && summary.length > 5) {
            s.currentSummary = summary;
            saveSettings();
            $('#id-current-summary-text').val(summary);
            console.log('[ID] Scene summary generated:', summary);
        }
    } catch (e) {
        console.error('[ID] Scene summary error:', e);
    }
}

function getAccumulatedSummary(charName) {
    const s = getSettings();
    const summary = s.currentSummary || '';
    if (!summary) return '';
    return `[Scene context for ${charName} — this character was NOT present for these events and only knows the general atmosphere, not specific details]\n${summary}`;
}

// --- EVENTS ---

function showCustomConfirm(message, onConfirm) {
    const theme = extension_settings[extensionName]?.theme || 'blue';
    $('#id-custom-confirm-overlay').attr('data-id-theme', theme);
    $('#id-custom-confirm-msg').text(message);
    $('#id-custom-confirm-overlay').addClass('active');
    $('#id-confirm-yes').off('click').on('click', () => { $('#id-custom-confirm-overlay').removeClass('active'); onConfirm(); });
    $('#id-confirm-no').off('click').on('click', () => { $('#id-custom-confirm-overlay').removeClass('active'); });
}

function openExtensionSettings(preventClick = false) {
    $('#id-modal-overlay').addClass('active');
    
    if (preventClick) {
        window._idSafeTime = Date.now() + 600;
    }

    renderModalContent();
    $('.id-tab-btn').removeClass('active');
    $('.id-tab-btn[data-tab="id-tab-presence"]').addClass('active');
    $('.id-tab-content').removeClass('active');
    $('#id-tab-presence').addClass('active');
}

// --- QUICK PANEL (Send Button Long Press) ---

function showSendButtonQuickPanel(event) {
    // Убираем старую панель если есть
    $('#id-send-quick-panel').remove();
    
    const ctx = getContext();
    if (!ctx.groupId) return;
    
    const activeChars = getActiveCharacters().filter(c => c !== ctx.name1);
    if (activeChars.length === 0) return;
    
    const chatSettings = getSettings();
    const ja = chatSettings.jointActive || [];
    
    let html = '<div id="id-send-quick-panel">';
    html += '<div class="id-sqp-header">';
    html += '<div class="id-sqp-title"><i class="fa-solid fa-reply"></i> Кто ответит?</div>';
    html += '<i class="fa-solid fa-gear id-sqp-settings" title="Настройки"></i>';
    html += '</div>';
    html += '<div class="id-sqp-chars">';
    
    activeChars.forEach(char => {
        const m = isCharMuted(char);
        const j = ja.includes(char);
        html += `<div class="id-sqp-char ${m ? 'id-sqp-muted' : ''} ${j ? 'id-sqp-joint' : ''}" data-name="${char}" title="${char}${m ? ' (мьют)' : ''}${j ? ' (связка)' : ''}">`;
        html += `<img class="id-sqp-avatar" src="${getCharAvatarUrl(char)}" alt="${char}">`;
        html += `<span class="id-sqp-name">${char}</span>`;
        html += `<div class="id-sqp-actions">`;
        html += `<i class="fa-solid fa-play id-sqp-trigger" title="Ответить"></i>`;
        html += `<i class="fa-solid ${m ? 'fa-eye-slash' : 'fa-eye'} id-sqp-mute-btn" title="${m ? 'Вкл' : 'Мьют'}"></i>`;
        html += `<i class="fa-solid fa-link id-sqp-joint-btn ${j ? 'id-sqp-joint-on' : ''}" title="Связать"></i>`;
        html += `</div></div>`;
    });
    
    html += '</div>';
    if (ja.length === 2) {
        html += `<div class="id-sqp-joint-label"><i class="fa-solid fa-link"></i> ${ja[0]} & ${ja[1]}</div>`;
    }
    html += '</div>';
    
    const panelHtml = $(html);
    const sendBtn = $('#send_but');
    
    // Добавляем в body чтобы избежать обрезки (overflow:hidden) в мобильном интерфейсе ST
    $('body').append(panelHtml);
    const panel = $('#id-send-quick-panel');
    
    // Позиционируем над кнопкой отправки по абсолютным координатам экрана
    if (sendBtn.length) {
        const rect = sendBtn[0].getBoundingClientRect();
        
        // Получаем реальные размеры панели после добавления в DOM
        const panelW = panel.outerWidth() || 240;
        const panelH = panel.outerHeight() || 150;
        
        // Вычисляем координаты: правый край панели = правый край кнопки, нижний край панели = 12px над кнопкой
        let pLeft = rect.right - panelW;
        let pTop = rect.top - panelH - 12;
        
        // Защита от улета за экран
        if (pLeft < 5) pLeft = 5;
        if (pTop < 5) pTop = 5;
        
        panel.css({
            position: 'fixed',
            top: pTop + 'px',
            left: pLeft + 'px',
            bottom: 'auto',
            right: 'auto',
            zIndex: 100000
        });
    } else {
        panel.css({
            position: 'fixed',
            bottom: '80px',
            right: '20px',
            top: 'auto',
            left: 'auto',
            zIndex: 100000
        });
    }
    
    // Анимация появления
    requestAnimationFrame(() => panel.addClass('id-sqp-visible'));
    
    // Обработчики
    panel.on('click', '.id-sqp-trigger', function(e) {
        e.stopPropagation();
        const name = $(this).closest('.id-sqp-char').data('name');
        panel.remove();
        _idFirstResponseReceived = false; // Разрешаем генерацию по явному запросу
        try {
            const stCtx = window.SillyTavern?.getContext?.();
            if (stCtx?.executeSlashCommandsWithOptions) {
                stCtx.executeSlashCommandsWithOptions(`/trigger "${name}"`);
            } else if (stCtx?.executeSlashCommands) {
                stCtx.executeSlashCommands(`/trigger "${name}"`);
            }
        } catch(err) { console.error('[ID] Quick trigger error:', err); }
    });
    
    panel.on('click', '.id-sqp-mute-btn', function(e) {
        e.stopPropagation();
        const name = $(this).closest('.id-sqp-char').data('name');
        const allChars = ctx.characters || [];
        const char = allChars.find(c => c.name === name);
        if (!char) return;
        const group = ctx.group || (ctx.groups || []).find(g => g.id === ctx.groupId);
        if (group) {
            if (!group.disabled_members) group.disabled_members = [];
            const idx = group.disabled_members.indexOf(char.avatar);
            if (idx >= 0) group.disabled_members.splice(idx, 1);
            else group.disabled_members.push(char.avatar);
        }
        saveSettings();
        // Пересоздаём панель
        panel.remove();
        showSendButtonQuickPanel(event);
    });
    
    panel.on('click', '.id-sqp-joint-btn', function(e) {
        e.stopPropagation();
        const name = $(this).closest('.id-sqp-char').data('name');
        const settings = getSettings();
        if (!settings.jointActive) settings.jointActive = [];
        if (settings.jointActive.includes(name)) {
            settings.jointActive = settings.jointActive.filter(n => n !== name);
        } else {
            if (settings.jointActive.length >= 2) settings.jointActive.shift();
            settings.jointActive.push(name);
        }
        saveSettings();
        renderGroupControlPanel();
        panel.remove();
        showSendButtonQuickPanel(event);
    });
    
    // Клик по аватарке = trigger
    panel.on('click', '.id-sqp-avatar', function(e) {
        e.stopPropagation();
        const name = $(this).closest('.id-sqp-char').data('name');
        panel.remove();
        _idFirstResponseReceived = false; // Разрешаем генерацию по явному запросу
        try {
            const stCtx = window.SillyTavern?.getContext?.();
            if (stCtx?.executeSlashCommandsWithOptions) {
                stCtx.executeSlashCommandsWithOptions(`/trigger "${name}"`);
            } else if (stCtx?.executeSlashCommands) {
                stCtx.executeSlashCommands(`/trigger "${name}"`);
            }
        } catch(err) { console.error('[ID] Quick trigger error:', err); }
    });
    
    // Кнопка настроек
    panel.on('click', '.id-sqp-settings', function(e) {
        e.stopPropagation();
        panel.remove();
        $(document).off('.sqpclose');
        openExtensionSettings(false);
    });
    
    // Закрытие по клику/тачу вне
    setTimeout(() => {
        $(document).on('click.sqpclose touchstart.sqpclose', function(e) {
            if (!$(e.target).closest('#id-send-quick-panel').length) {
                $('#id-send-quick-panel').remove();
                $(document).off('.sqpclose');
            }
        });
    }, 200);
}

function setupEvents() {
    // Предотвращение случайных кликов после долгого нажатия
    document.getElementById('id-modal-overlay')?.addEventListener('click', function(e) {
        if (window._idSafeTime && Date.now() < window._idSafeTime) {
            e.stopPropagation();
            e.preventDefault();
        }
    }, true);

    // Табы в модалке
    $(document).off('click', '.id-tab-btn').on('click', '.id-tab-btn', function(e) {
        e.preventDefault();
        const tabId = $(this).attr('data-tab');
        console.log("[ID] Tab click:", tabId);
        $('.id-tab-btn').removeClass('active');
        $('.id-tab-content').removeClass('active');
        $(this).addClass('active');
        $(`#${tabId}`).addClass('active');
        if (tabId === 'id-tab-settings') { toggleApiSettingsUI(); loadAutoParseSettings(); }
    });

    // Клик по аватарке в сообщении (ручное редактирование присутствия)
    $(document).off('click', '.id-presence-av').on('click', '.id-presence-av', function(e) {
        e.preventDefault(); e.stopPropagation();
        const charName = $(this).data('char');
        const mesBlock = $(this).closest('.mes');
        const mesId = mesBlock.attr('mesid');
        const ctx = getContext();
        const msg = ctx.chat?.[mesId];
        if (msg && msg.extra?.id_presence) {
            if (msg.extra.id_presence.includes(charName)) {
                // Удаляем
                msg.extra.id_presence = msg.extra.id_presence.filter(c => c !== charName);
            } else {
                // Добавляем
                msg.extra.id_presence.push(charName);
            }
            try { getContext().saveChat(); } catch(e) { console.error('[ID] saveChat error:', e); }
            updateChatUI();
        }
    });

    // GCP: Триггер ответа
    $(document).off('click', '.id-gcp-trigger').on('click', '.id-gcp-trigger', function(e) {
        e.stopPropagation();
        const name = $(this).closest('.id-gcp-char').data('name');
        console.log('[ID] Triggering response for:', name);
        _idFirstResponseReceived = false; // Разрешаем генерацию по явному запросу
        try {
            const stCtx = window.SillyTavern?.getContext?.();
            if (stCtx?.executeSlashCommandsWithOptions) {
                stCtx.executeSlashCommandsWithOptions(`/trigger "${name}"`);
            } else if (stCtx?.executeSlashCommands) {
                stCtx.executeSlashCommands(`/trigger "${name}"`);
            } else {
                const textarea = $('#send_textarea');
                if (textarea.length) {
                    const savedText = textarea.val() || '';
                    textarea.val(`/trigger "${name}"`);
                    $('#send_but').trigger('click');
                    setTimeout(() => {
                        const cur = textarea.val();
                        if (!cur || cur.startsWith('/trigger')) textarea.val(savedText);
                    }, 300);
                }
            }
        } catch(err) {
            console.error('[ID] Trigger error:', err);
        }
    });

    // GCP: Мьют/анмьют
    $(document).off('click', '.id-gcp-mute').on('click', '.id-gcp-mute', function(e) {
        e.stopPropagation();
        const name = $(this).closest('.id-gcp-char').data('name');
        console.log('[ID] Toggling mute for:', name);
        const context = getContext();
        const allChars = context.characters || [];
        const char = allChars.find(c => c.name === name);
        if (!char) return;
        const group = context.group || (context.groups || []).find(g => g.id === context.groupId);
        if (group) {
            if (!group.disabled_members) group.disabled_members = [];
            const idx = group.disabled_members.indexOf(char.avatar);
            if (idx >= 0) group.disabled_members.splice(idx, 1);
            else group.disabled_members.push(char.avatar);
        }
        const memberEl = $(`.group_member`).filter(function() {
            return $(this).find('.group_member_name').text().trim() === name;
        }).first();
        if (memberEl.length) memberEl.find('.group_member_mute').trigger('click');
        else saveSettings();
        renderGroupControlPanel();
    });

    // GCP: Совместный ответ (joint)
    $(document).off('click', '.id-gcp-joint').on('click', '.id-gcp-joint', function(e) {
        e.stopPropagation();
        const name = $(this).closest('.id-gcp-char').data('name');
        const settings = getSettings();
        if (!settings.jointActive) settings.jointActive = [];
        if (settings.jointActive.includes(name)) {
            settings.jointActive = settings.jointActive.filter(n => n !== name);
        } else {
            if (settings.jointActive.length >= 2) settings.jointActive.shift();
            settings.jointActive.push(name);
        }
        saveSettings();
        renderGroupControlPanel();
    });

    // Долгое нажатие на панель (GCP Toggle)
    let _idGcpLongFired = false;
    $(document).off('pointerdown.gcp').on('pointerdown.gcp', '#id-gcp-toggle', function(e) {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        _idGcpLongFired = false;
        window._idGcpLpTimer = setTimeout(() => {
            _idGcpLongFired = true;
            openExtensionSettings(true);
            $('#id-group-control-panel').data('isDragging', false);
            if (navigator.vibrate) navigator.vibrate(40);
            window.getSelection()?.removeAllRanges();
        }, 400);
    });
    $(document).off('pointerup.gcp pointerleave.gcp pointercancel.gcp').on('pointerup.gcp pointerleave.gcp pointercancel.gcp', '#id-gcp-toggle', function() {
        clearTimeout(window._idGcpLpTimer);
    });
    $(document).off('contextmenu.gcp').on('contextmenu.gcp', '#id-gcp-toggle', function(e) {
        if (_idGcpLongFired || window._idGcpLpTimer) {
            e.preventDefault();
            return false;
        }
    });

    // Клик по панели (GCP Toggle)
    $(document).off('click.idgcpclick').on('click.idgcpclick', '#id-gcp-toggle', function(e) {
        e.stopPropagation();
        const panel = $('#id-group-control-panel');
        
        if (panel.data('isDragging') || _idGcpLongFired) {
            _idGcpLongFired = false; 
            return;
        }

        panel.toggleClass('id-gcp-open');
        const content = $('#id-gcp-content');
        content.toggleClass('id-gcp-open');

        const ch = $(this).find('.id-gcp-chevron');
        const isOpen = content.hasClass('id-gcp-open');
        ch.toggleClass('fa-chevron-up', !isOpen).toggleClass('fa-chevron-down', isOpen);
    });

    // API Настройки
    $(document).off('change', '#id-api-source').on('change', '#id-api-source', function() {
        extension_settings[extensionName].api.source = $(this).val();
        saveSettings(); toggleApiSettingsUI();
    });
    $(document).off('change', '#id-api-profile').on('change', '#id-api-profile', function() {
        extension_settings[extensionName].api.profile = $(this).val();
        saveSettings();
    });
    $(document).off('click', '#id-refresh-profiles-btn').on('click', '#id-refresh-profiles-btn', refreshProfilesUI);
    $(document).off('click', '#id-test-connection-btn').on('click', '#id-test-connection-btn', testConnection);
    $(document).off('click', '#id-force-sync-btn').on('click', '#id-force-sync-btn', runLlmParser);

    // Чекбокс панели группы
    $(document).off('change', '#id-group-panel-toggle').on('change', '#id-group-panel-toggle', function() {
        extension_settings[extensionName].groupPanelEnabled = $(this).prop('checked');
        saveSettings();
        if ($(this).prop('checked')) renderGroupControlPanel(); else $('#id-group-control-panel').remove();
    });

    $(document).off('change', '#id-gcp-position').on('change', '#id-gcp-position', function() {
        extension_settings[extensionName].gcpPosition = $(this).val();
        saveSettings();
        $('#id-group-control-panel').remove();
        renderGroupControlPanel();
    });

    // Тема и размер
    $(document).off('change', '#id-theme-select').on('change', '#id-theme-select', function() {
        const theme = $(this).val();
        extension_settings[extensionName].theme = theme;
        applyTheme(theme);
        saveSettings();
    });
    $(document).off('change', '#id-eye-size-select').on('change', '#id-eye-size-select', function() {
        extension_settings[extensionName].eyeSize = $(this).val();
        saveSettings();
        updateChatUI();
    });

    // Авто-сводка
    $(document).off('change', '#id-auto-summary-toggle').on('change', '#id-auto-summary-toggle', function() {
        getSettings().autoSummary = $(this).prop('checked');
        saveSettings();
    });
    $(document).off('input change', '#id-current-summary-text').on('input change', '#id-current-summary-text', function() {
        getSettings().currentSummary = $(this).val();
        saveSettings();
    });
    $(document).off('change', '#id-summary-mode').on('change', '#id-summary-mode', function() {
        getSettings().summaryMode = $(this).val();
        saveSettings();
    });
    $(document).off('click', '#id-manual-summary-btn').on('click', '#id-manual-summary-btn', async function() {
        const ctx = getContext();
        if (!ctx.groupId) {
            toastr.warning('Работает только в группах', 'Immersion Director');
            return;
        }
        if (!ctx.chat || ctx.chat.length === 0) return;
        
        const btn = $(this);
        const originalHtml = btn.html();
        btn.html('<i class="fa-solid fa-spinner fa-spin"></i> Генерирую...');
        btn.prop('disabled', true);
        
        try {
            await generateSceneSummary(ctx.chat.length - 1, true); // true = force bypass autoSummary check
        } catch(e) {
            console.error(e);
        } finally {
            btn.html(originalHtml);
            btn.prop('disabled', false);
        }
    });

    // Долгое нажатие на кнопку отправки (#send_but) — открывает быструю панель выбора персонажа
    function _attachSendBtnLongPress() {
        const el = document.getElementById('send_but');
        if (!el || el._idLpAttached) return;
        el._idLpAttached = true;

        let _timer = null;
        let _fired = false;
        let _touchActive = false;

        function startLp(e) {
            clearTimeout(_timer);
            _fired = false;
            const ctx = getContext();
            if (!ctx.groupId) return;
            _timer = setTimeout(() => {
                _fired = true;
                console.log('[ID] Send button long-press FIRED');
                showSendButtonQuickPanel(e);
                if (navigator.vibrate) navigator.vibrate(40);
                try { window.getSelection()?.removeAllRanges(); } catch(ex) {}
            }, 500);
        }
        function cancelLp() {
            clearTimeout(_timer);
        }

        // === TOUCH (мобилки) ===
        el.addEventListener('touchstart', function(e) {
            _touchActive = true;
            startLp(e);
        }, { capture: true, passive: false });

        el.addEventListener('touchend', function(e) {
            cancelLp();
            if (_fired) {
                // Блокируем синтетический click после long-press
                e.preventDefault();
                e.stopImmediatePropagation();
                _fired = false;
            }
            setTimeout(() => { _touchActive = false; }, 300);
        }, { capture: true });

        el.addEventListener('touchcancel', function() {
            cancelLp();
            _touchActive = false;
        }, { capture: true });

        el.addEventListener('touchmove', function() {
            // Отмена long-press при скролле / движении пальца
            cancelLp();
        }, { capture: true, passive: true });

        // === MOUSE (десктоп) ===
        el.addEventListener('mousedown', function(e) {
            if (e.button !== 0) return;
            if (_touchActive) return; // Игнорируем mouse-события от тача
            startLp(e);
        }, { capture: true });

        el.addEventListener('mouseup', function() {
            if (_touchActive) return;
            cancelLp();
        }, { capture: true });

        el.addEventListener('mouseleave', function() {
            cancelLp();
        }, { capture: true });

        // === ОБЩИЕ БЛОКИРОВКИ ===
        el.addEventListener('click', function(e) {
            if (_fired) {
                _fired = false;
                e.stopImmediatePropagation();
                e.preventDefault();
            }
        }, { capture: true });

        el.addEventListener('contextmenu', function(e) {
            if (_fired) {
                e.preventDefault();
                e.stopImmediatePropagation();
            }
        }, { capture: true });

        console.log('[ID] Send button long-press attached successfully');
    }
    window._idAttachSendBtn = _attachSendBtnLongPress;
    _attachSendBtnLongPress();
    setTimeout(_attachSendBtnLongPress, 1000);
    setTimeout(_attachSendBtnLongPress, 3000);

    // Долгое нажатие на кнопку в меню расширений (Wand)
    let _wandLpTimer = null;
    let _wandLongFired = false;
    $(document).off('mousedown.idwand touchstart.idwand').on('mousedown.idwand touchstart.idwand', '#id-wand-btn', function(e) {
        if (e.type === 'mousedown' && e.button !== 0) return;
        _wandLongFired = false;
        _wandLpTimer = setTimeout(() => {
            _wandLongFired = true;
            openExtensionSettings(true);
            if (navigator.vibrate) navigator.vibrate(40);
            window.getSelection()?.removeAllRanges();
        }, 400);
    });
    $(document).off('mouseup.idwand mouseleave.idwand touchend.idwand touchcancel.idwand').on('mouseup.idwand mouseleave.idwand touchend.idwand touchcancel.idwand', '#id-wand-btn', function() {
        clearTimeout(_wandLpTimer);
    });
    $(document).off('contextmenu.idwand').on('contextmenu.idwand', '#id-wand-btn', function(e) {
        if (_wandLongFired || _wandLpTimer) {
            e.preventDefault();
            return false;
        }
    });

    $(document).off('click.idwand').on('click.idwand', '#id-wand-btn', function(e) {
        if (_wandLongFired) { _wandLongFired = false; e.preventDefault(); e.stopImmediatePropagation(); return; }
        $('#id-modal-overlay').toggleClass('active');
        if ($('#id-modal-overlay').hasClass('active')) { 
            renderModalContent(); 
            $('.id-tab-btn').removeClass('active');
            $('.id-tab-btn[data-tab="id-tab-presence"]').addClass('active');
            $('.id-tab-content').removeClass('active');
            $('#id-tab-presence').addClass('active');
        }
    });
    
    $(document).off('click', '#immersion-director-close').on('click', '#immersion-director-close', () => $('#id-modal-overlay').removeClass('active'));
    $(document).off('click', '#id-modal-overlay').on('click', '#id-modal-overlay', function(e) { if (e.target.id === 'id-modal-overlay') $(this).removeClass('active'); });

    // Кнопка принудительного старого контекста
    $(document).off('click', '#id-force-legacy-btn').on('click', '#id-force-legacy-btn', function() {
        showCustomConfirm('Это пометит всю текущую историю чата как "Все (Старое)" и удалит текущие метки присутствия. Продолжить?', () => {
            const ctx = getContext();
            if (!ctx.chat || !ctx.groupId) return;
            
            // Сохраняем флаг в extension_settings — это ТОЧНО переживёт перезагрузку
            const s = getSettings();
            s.forceLegacyUpTo = ctx.chat.length;
            saveSettings();
            
            // Помечаем сообщения в памяти
            ctx.chat.forEach(m => {
                m.extra = m.extra || {};
                delete m.extra.id_presence;
                m.extra.id_legacy = true;
            });
            
            // Пытаемся сохранить чат
            try { getContext().saveChat(); } catch(e) { console.error('[ID] saveChat error:', e); }
            
            updateChatUI();
            toastr.success('История помечена как старая', 'Immersion Director');
        });
    });

    // Авто-парсер: интервал
    $(document).off('change', '#id-auto-parse-interval').on('change', '#id-auto-parse-interval', function() {
        const val = parseInt($(this).val()) || 5;
        getSettings().autoParseInterval = Math.max(1, Math.min(50, val));
        saveSettings();
    });
}

// --- RENDER MODAL ---

function loadAutoParseSettings() {
    const s = getSettings();
    $('#id-auto-parse-interval').val(s.autoParseInterval || 5);
}

function initCustomSelects() {
    $('.id-custom-select').each(function() {
        const select = $(this);
        if (select.data('custom-select-init')) return;
        select.data('custom-select-init', true);
        
        const wrapper = $('<div class="id-custom-select-wrapper"></div>');
        const display = $('<div class="id-custom-select-display"></div>');
        const list = $('<div class="id-custom-select-list"></div>');
        
        select.after(wrapper);
        wrapper.append(display).append(list);
        
        function updateDisplay() {
            const selectedOpt = select.find('option:selected');
            display.text(selectedOpt.text() || '');
            list.find('.id-custom-select-option').removeClass('selected');
            list.find(`.id-custom-select-option[data-val="${selectedOpt.val()}"]`).addClass('selected');
        }
        
        function rebuildList() {
            list.empty();
            select.find('option').each(function() {
                const opt = $(this);
                const item = $(`<div class="id-custom-select-option" data-val="${opt.val()}">${opt.text()}</div>`);
                item.on('click', function(e) {
                    e.stopPropagation();
                    select.val(opt.val()).trigger('change');
                    updateDisplay();
                    wrapper.removeClass('open');
                    list.hide();
                });
                list.append(item);
            });
            updateDisplay();
        }
        
        rebuildList();
        
        const observer = new MutationObserver(rebuildList);
        observer.observe(select[0], { childList: true });
        select.on('change', updateDisplay);

        display.on('click', function(e) {
            e.stopPropagation();
            const isOpen = wrapper.hasClass('open');
            $('.id-custom-select-wrapper').removeClass('open').find('.id-custom-select-list').hide();
            if (!isOpen) {
                wrapper.addClass('open');
                list.show();
            }
        });
    });
    
    $(document).off('click.idcustomselect').on('click.idcustomselect', function() {
        $('.id-custom-select-wrapper').removeClass('open').find('.id-custom-select-list').hide();
    });
}

function renderModalContent() {
    renderPresenceUI();
    toggleApiSettingsUI();
    loadAutoParseSettings();
    // Summary tab
    const s = getSettings();
    $('#id-auto-summary-toggle').prop('checked', s.autoSummary || false);
    $('#id-summary-mode').val(s.summaryMode || 'separate');
    $('#id-current-summary-text').val(s.currentSummary || '');
    initCustomSelects();
}

function injectCSS() {
    if ($('#id-styles-injected').length === 0) {
        $('head').append(`
            <style id="id-styles-injected">
                .id-toggle { position: relative; display: inline-block; width: 34px; height: 18px; }
                .id-toggle input { opacity: 0; width: 0; height: 0; }
                .id-toggle-slider { position: absolute; cursor: pointer; top: 0; left: 0; right: 0; bottom: 0; background-color: var(--id-bg); border: 1px solid var(--id-border); transition: .2s; border-radius: 18px; }
                .id-toggle-slider:before { position: absolute; content: ""; height: 12px; width: 12px; left: 2px; bottom: 2px; background-color: var(--id-text-muted); transition: .2s; border-radius: 50%; }
                .id-toggle input:checked + .id-toggle-slider { background-color: var(--id-accent); border-color: var(--id-accent); }
                .id-toggle input:checked + .id-toggle-slider:before { transform: translateX(16px); background-color: #fff; }
                
                .id-custom-select-wrapper { position: relative; width: 100%; user-select: none; }
                .id-custom-select-display { background-color: var(--id-bg, rgba(0,0,0,0.2)); border: 1px solid var(--id-border, rgba(255,255,255,0.1)); color: var(--id-text, #e2e8f0); padding: 8px 30px 8px 12px; border-radius: 8px; font-size: 13px; cursor: pointer; transition: all 0.2s ease; position: relative; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
                .id-custom-select-display::after { content: ''; position: absolute; right: 12px; top: 50%; transform: translateY(-50%); width: 0; height: 0; border-left: 5px solid transparent; border-right: 5px solid transparent; border-top: 5px solid var(--id-text-muted, #888); }
                .id-custom-select-wrapper.open .id-custom-select-display { border-color: var(--id-accent); border-bottom-left-radius: 0; border-bottom-right-radius: 0; }
                .id-custom-select-wrapper.open .id-custom-select-display::after { transform: translateY(-50%) rotate(180deg); }
                .id-custom-select-list { position: absolute; top: 100%; left: 0; right: 0; background: var(--id-bg-primary, #1a1a2e); border: 1px solid var(--id-accent); border-top: none; border-bottom-left-radius: 8px; border-bottom-right-radius: 8px; z-index: 1000; display: none; max-height: 200px; overflow-y: auto; box-shadow: 0 4px 12px rgba(0,0,0,0.5); }
                .id-custom-select-option { padding: 8px 12px; font-size: 13px; color: var(--id-text, #e2e8f0); cursor: pointer; transition: background 0.1s; }
                .id-custom-select-option:hover { background: var(--id-accent-transparent, rgba(255,255,255,0.1)); color: var(--id-accent); }
                .id-custom-select-option.selected { background: var(--id-accent); color: #fff; font-weight: bold; }

                .id-presence-badge { position: absolute; bottom: 2px; right: 2px; width: 12px; height: 12px; border-radius: 50%; border: 2px solid var(--id-bg); z-index: 100; transition: all 0.3s; }
                .id-presence-badge.id-present { background: var(--id-success); box-shadow: 0 0 5px var(--id-success); }
                .id-presence-badge.id-absent { background: var(--id-danger); }
                .id-presence-av { cursor: pointer; transition: transform 0.2s; }
                .id-presence-av:hover { transform: scale(1.1); }
                .id-presence-av-container::-webkit-scrollbar { display: none; }
                .mes .avatar { position: relative !important; }

                #id-custom-confirm-overlay { display: none; position: fixed !important; top: 0 !important; left: 0 !important; width: 100vw !important; height: 100dvh !important; background: rgba(0,0,0,0.6) !important; z-index: 9999999 !important; align-items: center; justify-content: center; backdrop-filter: blur(4px); }
                #id-custom-confirm-overlay.active { display: flex; }
                #id-custom-confirm-box { background: var(--id-bg-primary, #1a1a2e); border: 1px solid var(--id-border, rgba(255,255,255,0.1)); border-radius: 12px; padding: 24px; width: 90%; max-width: 320px; text-align: center; color: var(--id-text, #e2e8f0); box-shadow: 0 8px 32px rgba(0,0,0,0.6); margin: auto; max-height: 90dvh; overflow-y: auto; }
                .id-confirm-btns .id-btn { padding: 10px 16px; font-size: 13px; border-radius: 8px; }
                
                /* Layout modes */
                #id-group-control-panel[data-pos="bottom"] { display: flex; flex-direction: column; width: 100%; }
                #id-group-control-panel[data-pos="left"] { display: flex; flex-direction: column-reverse; align-items: flex-start; width: 100%; margin-bottom: 5px; }
                #id-group-control-panel[data-pos="right"] { display: flex; flex-direction: column-reverse; align-items: flex-end; width: 100%; margin-bottom: 5px; }
                
                /* FAB modes */
                .id-gcp-fab { position: fixed !important; z-index: 10001 !important; width: auto !important; margin: 0 !important; }
                .id-gcp-fab #id-gcp-content { position: absolute; max-width: 260px; min-width: max-content; }
                .id-gcp-fab.fab-align-left #id-gcp-content { left: 0; right: auto; }
                .id-gcp-fab.fab-align-right #id-gcp-content { right: 0; left: auto; }
                .id-gcp-fab.fab-align-bottom #id-gcp-content { top: 100%; bottom: auto; margin-top: 8px; margin-bottom: 0; }
                .id-gcp-fab.fab-align-top #id-gcp-content { bottom: 100%; top: auto; margin-bottom: 8px; margin-top: 0; }
                .id-gcp-fab #id-gcp-toggle { cursor: grab; }
                .id-gcp-fab #id-gcp-toggle:active { cursor: grabbing; }
            </style>
        `);
    }
    
    if ($('#id-custom-confirm-overlay').length === 0) {
        $('body').append(`
            <div id="id-custom-confirm-overlay">
                <div id="id-custom-confirm-box">
                    <div style="font-size:32px; color:var(--id-accent); margin-bottom:10px;"><i class="fa-solid fa-triangle-exclamation"></i></div>
                    <div id="id-custom-confirm-msg" style="margin-bottom:20px; font-size:14px; line-height:1.4;"></div>
                    <div class="id-confirm-btns" style="display:flex; gap:10px;">
                        <button id="id-confirm-yes" class="id-btn" style="flex:1; background:var(--id-danger); color:#fff; border-color:var(--id-danger);">Да</button>
                        <button id="id-confirm-no" class="id-btn" style="flex:1;">Отмена</button>
                    </div>
                </div>
            </div>
        `);
    }
}

function renderPresenceUI() {
    const list = document.getElementById('id-presence-list'); if (!list) return;
    const ctx = getContext();
    if (!ctx.groupId) {
        list.innerHTML = '<div style="color:var(--id-text-muted); font-size:12px; text-align:center; padding:10px;">Система присутствия работает только в групповых чатах.</div>';
        return;
    }
    
    list.innerHTML = ''; 
    const activeChars = getActiveCharacters(); 
    const settings = getSettings();
    
    activeChars.forEach(char => {
        const isPresent = settings.activePresence.includes(char);
        list.insertAdjacentHTML('beforeend', `
            <div class="id-presence-item" style="display:flex; align-items:center; justify-content:space-between; padding:6px 10px; background:var(--id-bg); border:1px solid var(--id-border); border-radius:6px;">
                <div style="display:flex; align-items:center; gap:8px;">
                    <img src="${getCharAvatarUrl(char)}" style="width:24px; height:24px; border-radius:50%; object-fit:cover;">
                    <span style="font-weight:600; font-size:13px; color: ${isPresent ? 'var(--id-text)' : 'var(--id-text-muted)'}">${char}</span>
                </div>
                <label class="id-toggle" title="${isPresent ? 'Слышит' : 'Не слышит'}">
                    <input type="checkbox" class="id-presence-toggle" data-char="${char}" ${isPresent ? 'checked' : ''}>
                    <span class="id-toggle-slider"></span>
                </label>
            </div>
        `);
    });
    
    $('.id-presence-toggle').off('change').on('change', function() {
        const char = $(this).data('char');
        const isChecked = $(this).prop('checked');
        if (isChecked && !settings.activePresence.includes(char)) {
            settings.activePresence.push(char);
        } else if (!isChecked) {
            settings.activePresence = settings.activePresence.filter(c => c !== char);
        }
        saveSettings();
        renderPresenceUI(); // re-render to update colors
    });
}

function applyTheme(theme) {
    document.documentElement.setAttribute('data-id-theme', theme || 'blue');
    $('#id-modal-overlay').attr('data-id-theme', theme || 'blue');
    $('#id-group-control-panel').attr('data-id-theme', theme || 'blue');
}

// --- INIT ---

function injectWandButton() {
    if ($("#extensionsMenu").length > 0 && $("#id-menu-item-container").length === 0) {
        $("#extensionsMenu").append(`
            <div id="id-menu-item-container" class="extension_container interactable" tabindex="0">
                <div id="id-wand-btn" class="list-group-item flex-container flexGap5 interactable" tabindex="0" style="user-select:none; -webkit-touch-callout:none; align-items: center;">
                    <div class="menu_button extensionsMenuExtensionButton" style="width: 18px; height: 18px; min-width: 18px; padding: 0; margin: 0; transform: translateY(1px); -webkit-mask: url('https://img.icons8.ru/ios-filled/50/conference-call.png') center/contain no-repeat; mask: url('https://img.icons8.ru/ios-filled/50/conference-call.png') center/contain no-repeat; background-color: var(--id-accent, var(--SmartThemeQuoteColor));"></div>
                    <span>Immersion Director</span>
                </div>
            </div>
        `);
    }
}

async function init() {
    try {
        const response = await fetch(`${extensionFolderPath}/index.html?v=${Date.now()}`);
        if (response.ok) {
            const html = await response.text();
            $('#id-modal-overlay').remove(); // Remove old cached DOM
            document.body.insertAdjacentHTML('beforeend', html);
            
            injectCSS();
            setupEvents();
            $('#id-group-panel-toggle').prop('checked', extension_settings[extensionName]?.groupPanelEnabled || false);
            const savedTheme = extension_settings[extensionName]?.theme || 'blue';
            $('#id-theme-select').val(savedTheme);
            applyTheme(savedTheme);

            const savedEyeSize = extension_settings[extensionName]?.eyeSize || 'small';
            $('#id-eye-size-select').val(savedEyeSize);

            const savedGcpPos = extension_settings[extensionName]?.gcpPosition || 'bottom';
            $('#id-gcp-position').val(savedGcpPos);
    
            // --- GENERATE INTERCEPTOR ---
            globalThis.immersionDirectorInterceptor = async function(chat, contextSize, abort, type) {
                try {
                    _idInterceptorFiredForCurrentMsg = true;
                    globalThis.id_last_generation_type = type;
                    if (type === 'impersonate') {
                        // Очищаем зависший промпт совместного ответа
                        try { window.SillyTavern?.getContext()?.setExtensionPrompt?.('id_joint_response', '', 1, 0); } catch(e) {}
                        return; // При перевоплощении отправляем всё
                    }
                    const ctx = getContext();
                    if (!ctx.groupId) return; // Не фильтруем одиночные чаты
                    
                    // Блокируем цепочную генерацию: если первый ответ уже получен,
                    // не даём ST автоматически генерировать следующего персонажа
                    if (_idFirstResponseReceived) {
                        console.log('[ID] Blocking chain generation — first response already received, waiting for user input');
                        try {
                            if (abort && typeof abort.abort === 'function') abort.abort();
                        } catch(e) { console.warn('[ID] Chain abort:', e); }
                        return;
                    }
                    
                    tagMessagesWithState(); // Тегируем все новые сообщения текущим присутствием
                    
                    const s = getSettings(), ja = s.jointActive || [];
                    
                    // Определяем имя текущего отвечающего персонажа
                    let charId = typeof window !== 'undefined' ? window.this_chid : undefined;
                    let activeCharName = ctx.characters && charId !== undefined ? ctx.characters[charId]?.name : undefined;
                    let gc = activeCharName || ctx.name2;
                    let cleanGc = (gc || '').trim().toLowerCase();

                    console.log('[ID] Interceptor: generating character =', gc, '| cleanGc =', cleanGc);

                    // Совместный ответ — инжектим промпт
                    if (ja.length === 2 && ja.includes(gc)) {
                        const c1 = findGroupChar(ja[0], ctx);
                        const c2 = findGroupChar(ja[1], ctx);
                        let lp = `System Note: This is not a standard character. This is a structural entity functioning as an omniscient scene director.\nCore directives:\n1. Scan the prompt and chat history to identify all characters currently present in the scene.\n2. Utilize all available Lorebook/World Info entries for the identified characters to ensure accurate representation.\n3. Generate actions, thoughts, and dialogue for ALL active characters, not just one.\n4. Maintain the unique personalities, goals, and interpersonal dynamics of each character as defined in their lore.\n5. All characters in the current scene hold equal narrative weight. Do not center the response on a single NPC unless logically required by the immediate situation.\n\nYour answer should be ordinary and not break the Sillytavern parser. Don't use headlines in the form of character names. Write like a regular multi-character.\n\n[Active characters context]\n`;
                        if (c1) lp += `[${ja[0]}'s character card]\nDescription: ${c1.description || ''}\nPersonality: ${c1.personality || ''}\n`;
                        if (c2) lp += `[${ja[1]}'s character card]\nDescription: ${c2.description || ''}\nPersonality: ${c2.personality || ''}\n`;
                        try { window.SillyTavern?.getContext()?.setExtensionPrompt?.('id_joint_response', lp, 1, 0); } catch(e) {}
                    } else {
                        try { window.SillyTavern?.getContext()?.setExtensionPrompt?.('id_joint_response', '', 1, 0); } catch(e) {}
                    }

                    // Проверяем, отсутствует ли персонаж в текущей сцене
                    const isCharAbsent = !s.activePresence.map(x => x.trim().toLowerCase()).includes(cleanGc);
                    let removedCount = 0;

                    console.log('[ID] Interceptor: chat length before filter =', chat.length, '| isCharAbsent =', isCharAbsent);

                    for (let i = chat.length - 1; i >= 0; i--) {
                        const m = chat[i];

                        // Старые сообщения (до установки расширения) или без меток - пропускаем (видят все)
                        if (m.extra?.id_legacy || !m.extra?.id_presence) continue;

                        const msgPresence = m.extra.id_presence;

                        const rawAuthor = m.name;
                        const author = (rawAuthor || '').trim().toLowerCase();

                        let keep = true;
                        
                        // Логика для совместного ответа
                        if (ja.length === 2 && ja.includes(gc)) {
                            const c1 = ja[0].trim().toLowerCase();
                            const c2 = ja[1].trim().toLowerCase();
                            const p = msgPresence.map(x => x.trim().toLowerCase());
                            if (!p.includes(c1) && !p.includes(c2) && author !== c1 && author !== c2) {
                                keep = false;
                            }
                        } else {
                            const p = msgPresence.map(x => x.trim().toLowerCase());
                            if (!p.includes(cleanGc) && author !== cleanGc) {
                                keep = false;
                            }
                        }
                        
                        if (!keep) {
                            chat.splice(i, 1);
                            removedCount++;
                        }
                    }

                    // Если персонаж отсутствует и пропустил сообщения — подсказываем ИИ через скрытый промпт
                    if (isCharAbsent && removedCount > 0) {
                        // Собираем имена ДРУГИХ персонажей, за которых НЕЛЬЗЯ писать
                        const otherChars = s.activePresence.filter(n => n.trim().toLowerCase() !== cleanGc);
                        const forbidList = otherChars.length > 0 ? otherChars.join(', ') : 'any other character';
                        const absentNote = `[CRITICAL INSTRUCTION — SOLO CHARACTER RESPONSE]\nYou are writing ONLY as ${gc}. ${gc} is NOT in the main scene right now — they left or were separated earlier. ${gc} has NO knowledge of what happened while they were away.\n\nRULES YOU MUST FOLLOW:\n1. Write ONLY ${gc}'s actions, thoughts, and dialogue. Describe what ${gc} is doing right now in their own location.\n2. DO NOT write for, narrate actions of, or include dialogue from: ${forbidList}. They are in a different location. You have absolutely no authority to write for them.\n3. If ${gc} was called back or has a reason to return, you may describe ${gc} beginning to return — but still ONLY from ${gc}'s perspective.\n4. Do NOT copy the format of previous joint/multi-character posts in the chat history. This is a SINGLE character response.\n5. Keep the response strictly in-character as ${gc} alone.`;
                        try { window.SillyTavern?.getContext()?.setExtensionPrompt?.('id_absent_char', absentNote, 1, 0); } catch(e) {}
                        
                        // Инжектим накопленные сводки как контекст для слепого бота
                        const summaryCtx = getAccumulatedSummary(gc);
                        if (summaryCtx) {
                            try { window.SillyTavern?.getContext()?.setExtensionPrompt?.('id_scene_summary', summaryCtx, 1, 0); } catch(e) {}
                            console.log('[ID] Injected scene summary context for blind bot:', gc);
                        }
                        
                        console.log('[ID] Injected absent-character prompt for:', gc);
                    } else {
                        try { window.SillyTavern?.getContext()?.setExtensionPrompt?.('id_absent_char', '', 1, 0); } catch(e) {}
                        try { window.SillyTavern?.getContext()?.setExtensionPrompt?.('id_scene_summary', '', 1, 0); } catch(e) {}
                    }

                    // Если включён инлайн-режим сводки
                    if (s.autoSummary && s.summaryMode === 'inline') {
                        const inlinePrompt = `[System Note: Immersion Director]\nAt the very end of your response, append a brief summary enclosed in <scene_summary>...</scene_summary> tags. For EACH character in the story, write one short line: "CharName — location, brief activity." Include both characters present in the scene AND those who are elsewhere. DO NOT include specific dialogue, secret thoughts, or hidden plot details.`;
                        try { window.SillyTavern?.getContext()?.setExtensionPrompt?.('id_inline_summary', inlinePrompt, 1, 0); } catch(e) {}
                    } else {
                        try { window.SillyTavern?.getContext()?.setExtensionPrompt?.('id_inline_summary', '', 1, 0); } catch(e) {}
                    }

                    console.log('[ID] Interceptor: chat length after filter =', chat.length, '| removed =', removedCount);
                } catch(err) {
                    console.error('[ID] Generate interceptor error:', err);
                }
            };

            // После генерации: переименовываем сообщение для joint и извлекаем inline сводку
            eventSource.on(event_types.MESSAGE_RECEIVED, async (messageIndex) => {
                _idGenerationHandled = true;
                try {
                    const s = getSettings(), ja = s.jointActive || [];
                    const ctx = getContext();
                    const msg = ctx.chat?.[messageIndex];
                    if (!msg || msg.is_user) return;
                    
                    // Помечаем что первый ответ получен — блокируем цепочную генерацию
                    if (ctx.groupId) _idFirstResponseReceived = true;
                    
                    // Извлекаем инлайн-сводку
                    let inlineSummaryExtracted = false;
                    const regex = /<scene_summary>([\s\S]*?)<\/scene_summary>/i;
                    const match = msg.mes.match(regex);
                    if (match) {
                        const summaryText = match[1].trim();
                        msg.mes = msg.mes.replace(regex, '').trim(); // Удаляем из текста
                        
                        // Сохраняем сводку
                        if (summaryText) {
                            s.currentSummary = summaryText;
                            saveSettings();
                            $('#id-current-summary-text').val(summaryText);
                            inlineSummaryExtracted = true;
                            console.log('[ID] Inline scene summary extracted:', summaryText);
                        }
                        
                        // Обновляем текст в UI
                        const mesEl = $(`.mes[mesid="${messageIndex}"]`);
                        if (mesEl.length) {
                            const newHtml = typeof window.SillyTavern?.formatMessage === 'function' 
                                ? window.SillyTavern.formatMessage(msg.mes)
                                : window.converter?.makeHtml(msg.mes) || msg.mes;
                            mesEl.find('.mes_text').first().html(newHtml);
                        }
                    }

                    // Обработка совместного ответа
                    if (ja.length === 2 && ja.includes(msg.name)) {
                        const jointName = `${ja[0]} & ${ja[1]}`;
                        msg.name = jointName;
                        
                        // Чистим заголовки вида "Name1 & Name2:" / "Name2 & Name1:" из начала текста
                        if (msg.mes) {
                            const n1 = ja[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                            const n2 = ja[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                            // Убираем все варианты: "A & B:", "B & A:", "A and B:", "A и B:"
                            const headerPatterns = [
                                new RegExp(`^\\s*(?:\\*\\*)?${n1}\\s*(?:&|and|и)\\s*${n2}(?:\\*\\*)?\\s*:\\s*`, 'i'),
                                new RegExp(`^\\s*(?:\\*\\*)?${n2}\\s*(?:&|and|и)\\s*${n1}(?:\\*\\*)?\\s*:\\s*`, 'i'),
                                new RegExp(`^\\s*(?:\\*\\*)?${n1}(?:\\*\\*)?\\s*:\\s*`, 'i'),
                                new RegExp(`^\\s*(?:\\*\\*)?${n2}(?:\\*\\*)?\\s*:\\s*`, 'i'),
                            ];
                            for (const pat of headerPatterns) {
                                msg.mes = msg.mes.replace(pat, '');
                            }
                        }
                        
                        // Обновляем DOM
                        const mesEl2 = $(`.mes[mesid="${messageIndex}"]`);
                        if (mesEl2.length) {
                            mesEl2.attr('ch_name', jointName);
                            mesEl2.find('.ch_name').first().text(jointName);
                            // Обновляем текст сообщения в DOM после очистки заголовков
                            const newHtml = typeof window.SillyTavern?.formatMessage === 'function' 
                                ? window.SillyTavern.formatMessage(msg.mes)
                                : window.converter?.makeHtml(msg.mes) || msg.mes;
                            mesEl2.find('.mes_text').first().html(newHtml);
                        }
                        saveSettings();
                        updateChatUI();
                        renderGroupControlPanel();
                    }
                    
                    // Если включена автосводка, режим 'separate' (отдельный запрос) И мы НЕ извлекли инлайн сводку
                    if (s.autoSummary && s.summaryMode === 'separate' && !inlineSummaryExtracted) {
                        generateSceneSummary(messageIndex);
                    }
                    
                } catch(err) {
                    console.error('[ID] MESSAGE_RECEIVED error:', err);
                }
            });

            // Удаляем карточки персонажей из промпта при перевоплощении
            eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, (eventData) => {
                try {
                    if (globalThis.id_last_generation_type === 'impersonate') {
                        if (eventData && Array.isArray(eventData.chat)) {
                            const skipIds = [
                                'charDescription', 'charPersonality', 'scenario', 
                                'mesExamples', 'worldInfoBefore', 'worldInfoAfter', 
                                'groupNudge'
                            ];
                            eventData.chat = eventData.chat.filter(msg => !skipIds.includes(msg.identifier));
                        }
                    }
                } catch(e) {
                    console.error('[ID] Prompt setup error:', e);
                }
            });

            // Фикс #3: Авто-триггер генерации после отправки юзер-сообщения
            // Если ST не запустил генерацию (все замьючены кроме нужных, или стратегия MANUAL),
            // принудительно триггерим первого незамьюченного персонажа.
            // Используем флаги interceptor и MESSAGE_RECEIVED как надёжные сигналы,
            // чтобы не конфликтовать со встроенной генерацией ST.
            eventSource.on(event_types.USER_MESSAGE_RENDERED, (messageIndex, initiator) => {
                try {
                    // Игнорируем события, вызванные сторонними расширениями (например, DreamAlbum)
                    if (initiator === 'DreamAlbum' || (initiator && typeof initiator === 'string')) {
                        console.log(`[ID] Ignoring USER_MESSAGE_RENDERED triggered by ${initiator}`);
                        return;
                    }

                    const ctx = getContext();
                    if (!ctx.groupId) return;
                    
                    // Блокируем триггер, если это не последнее сообщение (например, редактирование старого поста)
                    if (messageIndex !== ctx.chat.length - 1) return;
                    
                    // Сбрасываем флаги — ждём, запустит ли ST генерацию сам
                    _idInterceptorFiredForCurrentMsg = false;
                    _idGenerationHandled = false;
                    _idFirstResponseReceived = false;
                    
                    const s = getSettings();
                    const ja = s.jointActive || [];
                    
                    // Даём ST 1.5с чтобы запустить свою генерацию
                    setTimeout(() => {
                        // Если наш interceptor уже вызван — ST сам начал генерировать
                        if (_idInterceptorFiredForCurrentMsg) {
                            console.log('[ID] Auto-trigger: interceptor already fired, ST is generating on its own');
                            return;
                        }
                        
                        // Если уже получили ответ — ST уже завершил генерацию
                        if (_idGenerationHandled) {
                            console.log('[ID] Auto-trigger: ST already completed generation, skipping');
                            return;
                        }
                        
                        // Дополнительная проверка через DOM/глобальные флаги
                        const isGenerating = window.is_send_press || window.is_group_generating || 
                            document.querySelector('#send_but .fa-circle-stop') !== null ||
                            document.querySelector('.mes_text .typing_indicator') !== null ||
                            document.querySelector('#loading_mes') !== null;
                        
                        if (isGenerating) {
                            console.log('[ID] Auto-trigger: generation already in progress, skipping');
                            return;
                        }
                        
                        // Находим незамьюченных персонажей
                        const activeChars = getActiveCharacters().filter(c => c !== ctx.name1);
                        const unmuted = activeChars.filter(c => !isCharMuted(c));
                        
                        if (unmuted.length === 0) {
                            console.log('[ID] Auto-trigger: no unmuted characters');
                            return;
                        }
                        
                        // Определяем кого триггерить
                        let triggerName;
                        if (ja.length === 2) {
                            triggerName = ja.find(n => unmuted.includes(n)) || unmuted[0];
                        } else {
                            triggerName = unmuted[0];
                        }
                        
                        console.log('[ID] Auto-trigger: ST did not generate on its own, forcing for:', triggerName);
                        
                        try {
                            const stCtx = window.SillyTavern?.getContext?.();
                            if (stCtx?.executeSlashCommandsWithOptions) {
                                stCtx.executeSlashCommandsWithOptions(`/trigger "${triggerName}"`);
                            } else if (stCtx?.executeSlashCommands) {
                                stCtx.executeSlashCommands(`/trigger "${triggerName}"`);
                            } else {
                                const textarea = $('#send_textarea');
                                if (textarea.length) {
                                    const savedText = textarea.val() || '';
                                    textarea.val(`/trigger "${triggerName}"`);
                                    $('#send_but').trigger('click');
                                    setTimeout(() => {
                                        const cur = textarea.val();
                                        if (!cur || cur.startsWith('/trigger')) textarea.val(savedText);
                                    }, 300);
                                }
                            }
                        } catch(cmdErr) {
                            console.error('[ID] Auto-trigger command error:', cmdErr);
                        }
                    }, 1500);
                } catch(err) {
                    console.error('[ID] Auto-trigger error:', err);
                }
            });

            setInterval(() => {
                injectWandButton();
                if (window._idAttachSendBtn) window._idAttachSendBtn();
                tagMessagesWithState(); // Tag messages globally every second
                updateChatUI();
                renderGroupControlPanel();
            }, 1000);

            eventSource.on(event_types.CHAT_CHANGED, () => {
                if ($('#id-modal-overlay').hasClass('active')) {
                    renderModalContent();
                }
            });
            
            console.log("[ImmersionDirector] Fully Initialized Version 3.0 (with generate_interceptor)");
        }
    } catch (e) { console.error("[ImmersionDirector] Init error:", e); }
}

jQuery(init);