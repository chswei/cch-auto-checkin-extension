// 彰基醫院自動打卡系統 - Content Script
// 處理網頁 DOM 操作和自動化打卡流程

// 注入外部腳本繞過 CSP 限制
function injectExternalScript() {
    const script = document.createElement('script');
    script.src = chrome.runtime.getURL('dialog-override.js');
    (document.head || document.documentElement).appendChild(script);
}

// 注入外部腳本
injectExternalScript();

class AutoPunchInHandler {
    constructor() {
        this.isRunning = false;
        this.currentIndex = 0;
        this.workDays = [];
        this.setupMessageListener();
        this.maxRetries = 3;
        this.retryDelay = 1500;
        this.userStopped = false;
        this.currentMode = null; // 'autofill' 或 'remove'
        this.removeData = null; // 存儲移除紀錄的參數
        
        // 班別對應表 - 根據實際網頁選項更新
        this.SHIFT_MAPPING = {
            'C02': 'C02：8-17半(無休)',
            'W02': 'W02：六8-12',
            'DW2': 'DW2：平值8-隔日12',
            'DW6': 'DW6：假8-隔日12',
            'DW2H': 'DW2H：平值8-隔日8(次日公休)',
            'DW4': 'DW4：六8-隔日8',
            'N': 'N：8-17半(午休1.5h)'
        };
        
        // 時間設定對應表
        this.TIME_SETTINGS = {
            'C02': { 
                checkIn: { hour: '08', minute: '00' }, 
                checkOut: { hour: '17', minute: '30' }, 
                isOvernight: false,
                description: '一般日班工作'
            },
            'W02': { 
                checkIn: { hour: '08', minute: '00' }, 
                checkOut: { hour: '12', minute: '00' }, 
                isOvernight: false,
                description: '週六半日班'
            },
            'DW2': { 
                checkIn: { hour: '08', minute: '00' }, 
                checkOut: { hour: '12', minute: '00' }, 
                isOvernight: true,
                description: '平日值班工作'
            },
            'DW6': { 
                checkIn: { hour: '08', minute: '00' }, 
                checkOut: { hour: '12', minute: '00' }, 
                isOvernight: true,
                description: '假日值班工作'
            },
            'DW2H': { 
                checkIn: { hour: '08', minute: '00' }, 
                checkOut: { hour: '08', minute: '00' }, 
                isOvernight: true,
                description: '平日值班(次日公休)'
            },
            'DW4': { 
                checkIn: { hour: '08', minute: '00' }, 
                checkOut: { hour: '08', minute: '00' }, 
                isOvernight: true,
                description: '週六值班工作'
            },
            'N': { 
                checkIn: { hour: '08', minute: '00' }, 
                checkOut: { hour: '17', minute: '30' }, 
                isOvernight: false,
                description: '一般日班(含午休)'
            }
        };
    }
    
    checkRunning() {
        return this.isRunning && !this.userStopped;
    }
    
    setupMessageListener() {
        chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
            if (message.type === 'START_AUTOFILL') {
                this.startAutofill(message.data, message.workMonth);
                sendResponse({ status: 'started' });
            } else if (message.type === 'START_REMOVE_RECORDS') {
                this.startRemoveRecords(message.data);
                sendResponse({ status: 'started' });
            } else if (message.type === 'STOP_AUTOFILL') {
                this.stopAutofill();
                sendResponse({ status: 'stopped' });
            } else if (message.type === 'RESUME_AUTOFILL') {
                this.resumeAutofill();
                sendResponse({ status: 'resumed' });
            }
            return true;
        });
    }
    
    async startRemoveRecords(data) {
        const { startDay, endDay } = data;
        this.isRunning = true;
        this.userStopped = false;
        this.currentIndex = 0;
        this.currentMode = 'remove';
        this.removeData = data;
        
        try {
            for (let day = startDay; day <= endDay && this.checkRunning(); day++) {
                this.currentIndex = day;
                
                try {
                    await this.removeSingleDayRecord(day);
                    // 只有在成功處理完單日後才更新進度
                    if (this.checkRunning()) {
                        this.updateProgress(day, endDay);
                    }
                } catch (error) {
                    if (!this.checkRunning()) return;
                    this.logMessage(`處理第 ${day} 天時發生錯誤: ${error.message}`, 'warning');
                }
                
                if (day < endDay && this.checkRunning()) {
                    await this.sleep(100);
                }
            }
            
            // 檢查是否正常完成（沒有被用戶停止）
            if (this.checkRunning()) {
                this.notifyComplete(true, null, true);  // 第三個參數表示是刪除操作
                this.logMessage('所有打卡紀錄已移除！', 'success');
            }
            
        } catch (error) {
            if (this.userStopped) {
                // 用戶停止，不當作錯誤處理
                return;
            }
            // 執行過程發生錯誤
            this.notifyComplete(false, error.message);
        } finally {
            if (!this.userStopped) {
                // 只有在正常完成時才重置
                this.isRunning = false;
            }
        }
    }
    
    async removeSingleDayRecord(date) {
        for (let retryCount = 0; retryCount < this.maxRetries; retryCount++) {
            if (!this.checkRunning()) return;
            
            try {
                const rowBefore = this.getRowText(date);
                const dialog = await this.openDialogForDate(date);
                if (!dialog) {
                    if (!this.checkRunning()) return;
                    throw new Error('打卡對話框未出現或驗證失敗');
                }

                if (!this.checkRunning()) return;

                // 尋找並點擊刪除按鈕
                await this.clickDeleteButton(dialog);

                if (!this.checkRunning()) return;

                await this.waitForDialogCloseWithValidation();

                // 等待該日資料列更新（表格重新載入），最多 500ms
                await this.waitForRowUpdate(date, rowBefore, 500);

                return; // 成功完成
                
            } catch (error) {
                if (!this.checkRunning()) return;
                
                this.logMessage(`處理 ${date} 號時發生錯誤: ${error.message}（正在自動重試...）`, 'warning');
                
                if (retryCount < this.maxRetries - 1) {
                    await this.sleep(this.retryDelay);
                    await this.ensureDialogClosed();
                } else {
                    if (!this.checkRunning()) return;
                    throw new Error(`處理 ${date} 號失敗，已重試 ${this.maxRetries} 次: ${error.message}`);
                }
            }
        }
    }
    
    async clickDeleteButton(dialog) {
        // 尋找垃圾桶（刪除）按鈕
        let deleteButton = null;
        
        // 方法1：找包含 mat-icon 的按鈕，且 mat-icon 的 title 包含「移除」
        const iconButtons = dialog.querySelectorAll('button:has(mat-icon)');
        for (const btn of iconButtons) {
            const icon = btn.querySelector('mat-icon');
            if (icon && (icon.title?.includes('移除') || icon.title?.includes('刪除'))) {
                deleteButton = btn;
                break;
            }
        }
        
        // 方法2：如果沒找到，嘗試找所有包含 mat-icon 的按鈕中的第二個（通常第一個是編輯，第二個是刪除）
        if (!deleteButton) {
            const buttons = dialog.querySelectorAll('button:has(mat-icon)');
            if (buttons.length >= 2) {
                deleteButton = buttons[1]; // 第二個按鈕
            }
        }
        
        // 方法3：如果還是沒找到，找所有 mat-icon 按鈕並檢查父元素
        if (!deleteButton) {
            const icons = dialog.querySelectorAll('mat-icon');
            for (const icon of icons) {
                const button = icon.closest('button');
                if (button && icon.textContent?.includes('delete')) {
                    deleteButton = button;
                    break;
                }
            }
        }
        
        if (deleteButton) {
            // 檢查按鈕是否可點擊（有紀錄才能刪除）
            if (!deleteButton.disabled) {
                deleteButton.click();
                this.logMessage(`成功刪除第 ${this.currentIndex} 天的打卡紀錄`, 'info');
            } else {
                this.logMessage(`第 ${this.currentIndex} 天無打卡紀錄，跳過`, 'info');
            }
        } else {
            this.logMessage(`第 ${this.currentIndex} 天找不到刪除按鈕，跳過`, 'info');
        }
        
        // 確保對話框關閉
        await this.ensureDialogClosed();
    }
    
    stopAutofill() {
        if (this.isRunning) {
            this.isRunning = false;
            this.userStopped = true;
            // 立即顯示停止訊息
            this.logMessage('用戶停止執行', 'info');
            this.notifyComplete(false, '用戶停止執行');
        }
    }

    async resumeAutofill() {
        if (this.userStopped) {
            this.isRunning = true;
            this.userStopped = false;
            this.logMessage('恢復執行中...', 'info');
            
            // 先確保對話框被關閉
            await this.ensureDialogClosed();
            
            if (this.currentMode === 'autofill' && this.workDays && this.workDays.length > 0) {
                // 先顯示當前進度
                this.updateProgress(this.currentIndex, this.workDays.length);
                this.continueFromCurrentIndex();
            } else if (this.currentMode === 'remove' && this.removeData) {
                // 恢復移除紀錄操作
                this.continueRemoveRecords();
            }
        }
    }

    async continueFromCurrentIndex() {
        try {
            for (let i = this.currentIndex; i < this.workDays.length && this.checkRunning(); i++) {
                this.currentIndex = i;
                const workDay = this.workDays[i];
                
                try {
                    await this.processSingleDay(workDay);
                    // 只有在成功處理完單日後才更新進度
                    if (this.checkRunning()) {
                        this.updateProgress(i + 1, this.workDays.length);
                    }
                } catch (error) {
                    if (!this.checkRunning()) return;
                }
                
                if (i < this.workDays.length - 1 && this.checkRunning()) {
                    await this.sleep(100);
                }
            }
            
            // 檢查是否正常完成（沒有被用戶停止）
            if (this.checkRunning()) {
                // 所有打卡記錄處理完成
                this.notifyComplete(true);
                this.logMessage('自動打卡完成！', 'success');
            }
            
        } catch (error) {
            if (this.userStopped) {
                // 用戶停止，不當作錯誤處理
                return;
            }
            // 執行過程發生錯誤
            this.notifyComplete(false, error.message);
        } finally {
            if (this.checkRunning()) {
                // 只有在正常完成時才重置
                this.isRunning = false;
                this.userStopped = false;
            }
        }
    }

    async continueRemoveRecords() {
        const { startDay, endDay } = this.removeData;
        
        try {
            // 從當前索引繼續處理移除紀錄
            for (let day = this.currentIndex; day <= endDay && this.checkRunning(); day++) {
                this.currentIndex = day;
                
                try {
                    await this.removeSingleDayRecord(day);
                    // 只有在成功處理完單日後才更新進度
                    if (this.checkRunning()) {
                        this.updateProgress(day, endDay);
                    }
                } catch (error) {
                    if (!this.checkRunning()) return;
                    this.logMessage(`處理第 ${day} 天時發生錯誤: ${error.message}`, 'warning');
                }
                
                if (day < endDay && this.checkRunning()) {
                    await this.sleep(100);
                }
            }
            
            // 檢查是否正常完成（沒有被用戶停止）
            if (this.checkRunning()) {
                this.notifyComplete(true, null, true);  // 第三個參數表示是刪除操作
                this.logMessage('所有打卡紀錄已移除！', 'success');
            }
            
        } catch (error) {
            if (this.userStopped) {
                // 用戶停止，不當作錯誤處理
                return;
            }
            // 執行過程發生錯誤
            this.notifyComplete(false, error.message);
        } finally {
            if (!this.userStopped) {
                // 只有在正常完成時才重置
                this.isRunning = false;
            }
        }
    }
    
    async startAutofill(workDaysData, workMonth) {
        if (this.isRunning) {
            // 已經在執行中
            return;
        }

        this.isRunning = true;
        this.userStopped = false;
        this.currentIndex = 0;
        this.workDays = workDaysData;
        this.currentMode = 'autofill';

        try {
            // 網頁工作月與擴充功能所選月份不同時，先自動切換
            if (workMonth) {
                await this.ensureWorkMonth(workMonth.year, workMonth.month);
                if (!this.checkRunning()) return;
            }

            for (let i = 0; i < this.workDays.length && this.checkRunning(); i++) {
                this.currentIndex = i;
                const workDay = this.workDays[i];
                
                try {
                    await this.processSingleDay(workDay);
                    // 只有在成功處理完單日後才更新進度
                    if (this.checkRunning()) {
                        this.updateProgress(i + 1, this.workDays.length);
                    }
                } catch (error) {
                    if (!this.checkRunning()) return;
                }
                
                if (i < this.workDays.length - 1 && this.checkRunning()) {
                    await this.sleep(100);
                }
            }
            
            // 檢查是否正常完成（沒有被用戶停止）
            if (this.checkRunning()) {
                // 所有打卡記錄處理完成
                this.notifyComplete(true);
                this.logMessage('自動打卡完成！', 'success');
            }
            
        } catch (error) {
            if (this.userStopped) {
                // 用戶停止，不當作錯誤處理
                return;
            }
            // 執行過程發生錯誤（實際上很少觸發）
            this.notifyComplete(false, error.message);
        } finally {
            // 只在正常完成時重置狀態，停止時保持 userStopped = true
            if (!this.userStopped) {
                this.isRunning = false;
            }
        }
    }
    
    async processSingleDay(workDay) {
        for (let retryCount = 0; retryCount < this.maxRetries; retryCount++) {
            if (!this.checkRunning()) return;
            
            try {
                const rowBefore = this.getRowText(workDay.date);
                const dialog = await this.openDialogForDate(workDay.date);
                if (!dialog) {
                    if (!this.checkRunning()) return;
                    throw new Error('打卡對話框未出現或驗證失敗');
                }
                
                if (!this.checkRunning()) return;
                
                await this.fillPunchInData(dialog, workDay);
                
                if (!this.checkRunning()) return;
                
                await this.submitForm(dialog);
                await this.waitForDialogCloseWithValidation();

                // 等待該日資料列顯示新紀錄（表格重新載入），最多 800ms
                await this.waitForRowUpdate(workDay.date, rowBefore, 800);

                return; // 成功完成
                
            } catch (error) {
                if (!this.checkRunning()) return;
                
                this.logMessage(`處理 ${workDay.date} 號時發生錯誤: ${error.message}（正在自動重試...）`, 'warning');
                
                if (retryCount < this.maxRetries - 1) {
                    await this.sleep(this.retryDelay);
                    await this.ensureDialogClosed();
                } else {
                    if (!this.checkRunning()) return;
                    throw new Error(`處理 ${workDay.date} 號失敗，已重試 ${this.maxRetries} 次: ${error.message}`);
                }
            }
        }
    }
    
    // 根據日期 cell 內容比對，避免依賴 nth-child 位置
    // mat-cell[1] 的格式為 "MM/DD"，例如 "03/01"
    findRowByDate(date) {
        for (const row of document.querySelectorAll('mat-row')) {
            const dateCell = row.querySelectorAll('mat-cell')[1];
            if (dateCell) {
                const match = dateCell.textContent.trim().match(/^(\d{2})\/(\d{2})$/);
                if (match && parseInt(match[2], 10) === date) {
                    return row;
                }
            }
        }
        return null;
    }

    // ===== 工作月切換 =====

    formatWorkMonth(year, month) {
        return `${year}/${String(month + 1).padStart(2, '0')}`;
    }

    // 找到頁面上方「工作月」輸入框（排除對話框中的輸入框）
    findWorkMonthInput() {
        const isOutsideDialog = (el) => !el.closest('[role="dialog"], mat-dialog-container');

        const direct = Array.from(document.querySelectorAll('input[aria-label="工作月"], input[placeholder="工作月"]'))
            .find(isOutsideDialog);
        if (direct) return direct;

        const label = Array.from(document.querySelectorAll('div, span, label'))
            .find(el => el.children.length === 0 &&
                        el.textContent.trim().replace(/[：:]$/, '') === '工作月' &&
                        isOutsideDialog(el));
        if (!label) return null;

        let node = label;
        for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
            const input = Array.from(node.querySelectorAll('input'))
                .find(el => label.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
            if (input) return input;
        }
        return null;
    }

    // 表格中的日期（MM/DD）是否全部屬於目標月份
    tableShowsMonth(month) {
        const months = Array.from(document.querySelectorAll('mat-row'))
            .map(row => {
                const cell = row.querySelectorAll('mat-cell')[1];
                const match = cell && cell.textContent.trim().match(/^(\d{2})\/(\d{2})$/);
                return match ? parseInt(match[1], 10) : null;
            })
            .filter(m => m !== null);
        return months.length > 0 && months.every(m => m === month + 1);
    }

    isWorkMonthReady(year, month) {
        const input = this.findWorkMonthInput();
        return !!input && input.value.trim() === this.formatWorkMonth(year, month) && this.tableShowsMonth(month);
    }

    async ensureWorkMonth(year, month) {
        const target = this.formatWorkMonth(year, month);
        let input = this.findWorkMonthInput();
        if (!input) {
            throw new Error('找不到網頁上的「工作月」欄位，請確認位於打卡補登作業頁面');
        }

        // 已是目標月份：等表格載入完成即可
        if (input.value.trim() === target) {
            if (await this.waitForCondition(() => this.tableShowsMonth(month), 5000, 50)) return;
        }

        const current = input.value.trim();
        this.logMessage(`網頁工作月為 ${current}，自動切換工作月至 ${target}...`, 'info');

        // 方法一：透過日曆選擇器點選月份（與手動操作相同）
        try {
            await this.selectWorkMonthViaCalendar(input, year, month);
        } catch (error) {
            this.closeDatepicker();
        }
        if (!this.checkRunning()) return;

        let ready = await this.waitForCondition(() => this.isWorkMonthReady(year, month), 8000, 50);

        // 方法二：直接輸入值並觸發事件
        if (!ready && this.checkRunning()) {
            this.closeDatepicker();
            input = this.findWorkMonthInput() || input;
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
            input.focus();
            setter.call(input, target);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
            input.dispatchEvent(new Event('blur', { bubbles: true }));
            input.blur();
            ready = await this.waitForCondition(() => this.isWorkMonthReady(year, month), 8000, 50);
        }

        if (!this.checkRunning()) return;
        if (!ready) {
            throw new Error(`無法自動將工作月切換至 ${target}，請手動切換後再按開始`);
        }

        this.logMessage(`已切換工作月至 ${target}`, 'info');
    }

    async selectWorkMonthViaCalendar(input, year, month) {
        // 找到工作月旁的日曆按鈕
        let toggle = null;
        let node = input.parentElement;
        for (let depth = 0; node && !toggle && depth < 6; depth++, node = node.parentElement) {
            toggle = node.querySelector('mat-datepicker-toggle button, button[aria-label="Open calendar"]');
        }
        if (!toggle) throw new Error('找不到工作月日曆按鈕');

        toggle.click();

        const isCalendarIdle = () => {
            const content = document.querySelector('mat-datepicker-content');
            return content !== null &&
                   document.querySelector('.mat-calendar-body') !== null &&
                   !content.classList.contains('ng-animating') &&
                   content.getAnimations({ subtree: true }).length === 0;
        };
        if (!await this.waitForCondition(isCalendarIdle, 3000, 20)) {
            throw new Error('工作月日曆未開啟');
        }

        const cellsOf = (view) => Array.from(document.querySelectorAll(`${view} .mat-calendar-body-cell`));
        const clickCell = (cell) => {
            if (!cell || cell.classList.contains('mat-calendar-body-disabled') || cell.getAttribute('aria-disabled') === 'true') {
                throw new Error('目標月份無法選取');
            }
            cell.click();
        };
        const yearText = String(year);
        let monthPicked = false;

        // 依目前日曆檢視逐步點選：多年檢視 → 選年；年檢視 → 選月；日檢視 → 選 1 號
        for (let step = 0; step < 10 && this.checkRunning(); step++) {
            if (!document.querySelector('mat-calendar')) return; // 日曆已關閉 = 選取完成

            if (document.querySelector('mat-multi-year-view')) {
                const cells = cellsOf('mat-multi-year-view');
                const yearCell = cells.find(cell => cell.textContent.trim() === yearText);
                if (yearCell) {
                    clickCell(yearCell);
                } else {
                    const firstYear = parseInt(cells[0]?.textContent.trim(), 10);
                    const btn = document.querySelector(year < firstYear ? 'button.mat-calendar-previous-button' : 'button.mat-calendar-next-button');
                    if (!btn) throw new Error('無法切換年份');
                    btn.click();
                }
            } else if (document.querySelector('mat-year-view')) {
                const periodText = document.querySelector('.mat-calendar-period-button')?.textContent || '';
                if (!periodText.includes(yearText)) {
                    document.querySelector('.mat-calendar-period-button')?.click();
                } else {
                    const cells = cellsOf('mat-year-view');
                    if (cells.length !== 12) throw new Error('月份選項數量異常');
                    clickCell(cells[month]);
                    monthPicked = true;
                    // 等待日曆關閉（月份選擇器）或進入日檢視，避免重複點擊
                    await this.waitForCondition(() => !document.querySelector('mat-calendar') ||
                                                      document.querySelector('mat-month-view') !== null, 1500, 20);
                }
            } else if (document.querySelector('mat-month-view')) {
                if (monthPicked) {
                    const firstDay = cellsOf('mat-month-view').find(cell => cell.textContent.trim() === '1');
                    clickCell(firstDay);
                } else {
                    // 從日檢視跳到多年檢視重新選年、月
                    document.querySelector('.mat-calendar-period-button')?.click();
                }
            }

            await this.sleep(150);
        }

        if (document.querySelector('mat-calendar')) {
            throw new Error('工作月日曆未正常關閉');
        }
    }

    getRowText(date) {
        const row = this.findRowByDate(date);
        return row ? row.textContent : null;
    }

    // 送出後等待該日資料列內容改變（代表表格已重新載入），取代固定延遲
    async waitForRowUpdate(date, rowBefore, timeout) {
        if (rowBefore === null) {
            await this.sleep(timeout);
            return false;
        }
        return this.waitForCondition(() => {
            const text = this.getRowText(date);
            return text !== null && text !== rowBefore;
        }, timeout, 30);
    }

    // 點擊編輯按鈕開啟對話框；若 1.5 秒內沒反應（例如表格剛重新渲染、按鈕已失效），重新查找按鈕再點一次
    async openDialogForDate(date) {
        for (let attempt = 0; attempt < 2; attempt++) {
            if (!this.checkRunning()) return null;

            // 對話框已出現只是資料還在載入（實測對話框約 20–40ms 就會建立），繼續等而不要重複點擊
            if (attempt > 0 && document.querySelector('[role="dialog"]')) {
                return await this.waitForDialogWithValidation(3500);
            }

            const editButton = await this.findEditButtonByDate(date);
            if (!editButton) {
                throw new Error(`找不到 ${date} 號的編輯按鈕`);
            }

            editButton.click();

            const dialog = await this.waitForDialogWithValidation(attempt === 0 ? 1500 : 3500);
            if (dialog) return dialog;
        }
        return null;
    }

    async findEditButtonByDate(date) {
        try {
            // 智能等待Angular Material表格載入完成
            const tableFound = await this.waitForCondition(() => {
                return document.querySelector('mat-row') !== null;
            }, 5000, 100);
            
            if (!tableFound) {
                throw new Error('找不到打卡記錄表格');
            }
            
            const targetRow = this.findRowByDate(date);

            if (!targetRow) {
                throw new Error(`找不到 ${date} 號的資料行`);
            }
            
            const editButton = targetRow.querySelector('button');
            if (!editButton) {
                throw new Error(`找不到第 ${date} 天的編輯按鈕`);
            }
            
            return editButton;
            
        } catch (error) {
            this.logMessage(`查找編輯按鈕失敗: ${error.message}`, 'error');
            return null;
        }
    }
    
    
    async fillPunchInData(dialog, workDay) {
        let timeSetting = this.TIME_SETTINGS[workDay.shift];
        if (!timeSetting) {
            throw new Error(`未知的班別: ${workDay.shift}`);
        }
        
        // 如果是加班日，動態調整C02班別的簽退時間
        if (workDay.isOvertime && workDay.shift === 'C02') {
            timeSetting = {
                ...timeSetting,
                checkOut: { hour: '20', minute: '00' },
                description: '加班日工作'
            };
        }
        
        // 1. 設定班別（跳過部門選擇，保持預設值）
        await this.selectShift(dialog, workDay.shift);
        
        // 2. 設定簽退時間
        await this.setCheckOutTime(dialog, timeSetting.checkOut, timeSetting.isOvernight);
        
        // 已完成班別設定
    }
    
    async selectShift(dialog, shift) {
        const shiftName = this.SHIFT_MAPPING[shift];
        if (!shiftName) {
            throw new Error(`未知的班別對應: ${shift}`);
        }
        try {
            // 優先查找原生 select 元素
            const shiftSelect = dialog.querySelector('select[aria-label="班別"]');
            
            if (shiftSelect) {
                // 原生 select 元素的處理方式
                
                // 直接設定值
                shiftSelect.value = shift;
                shiftSelect.dispatchEvent(new Event('change', { bubbles: true }));
                
                return;
            }
            
            // 查找班別的 combobox 元素 
            const comboboxes = dialog.querySelectorAll('[role="combobox"]');
            
            if (comboboxes.length >= 2) {
                // 班別選擇器一定是第二個 combobox（第一個是部門）
                const shiftCombobox = comboboxes[1];
                
                // 使用 combobox 專用方法選擇班別
                await this.selectDropdownValue(shiftCombobox, shiftName, '班別', 'combobox');
                
                this.logMessage(`成功選擇班別: ${shiftName}`, 'success');
                return;
            } else {
                // combobox 數量不足
                throw new Error(`找不到班別選擇元素。預期至少 2 個 combobox（部門、班別），實際只有 ${comboboxes.length} 個。`);
            }
            
        } catch (error) {
            this.logMessage(`選擇班別失敗: ${error.message}`, 'error');
            throw error;
        }
    }
    
    
    async setCheckOutTime(dialog, timeSettings, isOvernight) {
        try {
            // 如果是跨夜班別，需要先設定簽退日期
            if (isOvernight) {
                await this.setCheckOutDate(dialog);
            }
            
            // 查找簽退時間的 mat-select 元素
            const allMatSelects = dialog.querySelectorAll('mat-select[name="HourStart"], mat-select[name="MinuteStart"]');
            
            
            if (allMatSelects.length >= 4) {
                // 假設後兩個是簽退時間：簽退小時、簽退分鐘
                const hourSelect = allMatSelects[2];  // 第3個是簽退小時
                const minuteSelect = allMatSelects[3]; // 第4個是簽退分鐘
                
                // 設定簽退小時
                await this.selectDropdownValue(hourSelect, timeSettings.hour, '簽退小時', 'matselect');
                
                // 設定簽退分鐘
                await this.selectDropdownValue(minuteSelect, timeSettings.minute, '簽退分鐘', 'matselect');
            } else {
                throw new Error(`時間相關的 mat-select 數量不足，預期至少4個，實際 ${allMatSelects.length} 個`);
            }
            
        } catch (error) {
            this.logMessage(`設定簽退時間失敗: ${error.message}`, 'error');
            throw error;
        }
    }
    
    // 統一的下拉選單處理函數
    async selectDropdownValue(element, value, fieldName, type) {
        if (!this.isRunning) return;
        
        try {
            // 對於時間選擇（數字），確保兩位數格式；對於班別名稱（字串），直接使用
            let searchValues;
            if (fieldName.includes('小時') || fieldName.includes('分鐘')) {
                // 時間選擇：確保兩位數格式 '08'
                const paddedValue = String(value).padStart(2, '0');
                searchValues = [paddedValue];
            } else {
                // 班別名稱：直接使用原值
                searchValues = [value];
            }
            
            // 檢查當前值是否已正確
            const currentValue = this.getCurrentValue(element, type);
            if (searchValues.includes(currentValue)) return;
            
            // 點擊打開下拉選單
            this.clickDropdownTrigger(element, type);
            
            // 等待選項出現
            const options = await this.waitForOptions(type, element);
            if (!options.length) {
                throw new Error(`${fieldName}: 選項未在預期時間內出現`);
            }
            
            // 選擇目標值
            const found = this.selectOptionByValue(options, searchValues);
            if (!found) {
                const availableOptions = options.map(opt => opt.textContent?.trim() || '').filter(text => text).join(', ');
                throw new Error(`${fieldName}: 找不到值 "${value}"。可用選項: [${availableOptions}]`);
            }
            
        } catch (error) {
            this.logMessage(`${fieldName}: 設定失敗: ${error.message}`, 'error');
            throw error;
        }
    }
    
    getCurrentValue(element, type) {
        if (type === 'combobox') {
            const currentValueElement = element.querySelector('generic');
            return currentValueElement?.textContent?.trim() || '';
        } else {
            const valueSelectors = ['.mat-mdc-select-min-line', '.mat-mdc-select-value-text', '.mat-select-value-text'];
            for (const selector of valueSelectors) {
                const valueElement = element.querySelector(selector);
                if (valueElement?.textContent?.trim()) {
                    return valueElement.textContent.trim();
                }
            }
        }
        return '';
    }
    
    clickDropdownTrigger(element, type) {
        if (type === 'combobox') {
            element.click();
        } else {
            const trigger = element.querySelector('.mat-mdc-select-trigger');
            (trigger || element).click();
        }
    }
    
    async waitForOptions(type, element = null) {
        const selectors = type === 'combobox' ? ['option'] : ['mat-option', '.mat-option', '[role="option"]'];

        let options = [];
        const appeared = await this.waitForCondition(() => {
            // mat-select 開啟時會以 aria-controls / aria-owns 指向自己的面板，
            // 優先只取該面板的選項，避免抓到上一個下拉選單正在關閉中的舊選項
            const panelId = type === 'matselect'
                ? (element?.getAttribute('aria-controls') || element?.getAttribute('aria-owns'))
                : null;
            const panel = panelId ? document.getElementById(panelId.split(' ')[0]) : null;
            if (panel) {
                const panelOptions = panel.querySelectorAll('mat-option, [role="option"]');
                if (panelOptions.length > 0) {
                    options = Array.from(panelOptions);
                    return true;
                }
                return false;
            }
            for (const selector of selectors) {
                const foundOptions = document.querySelectorAll(selector);
                if (foundOptions.length > 0) {
                    options = Array.from(foundOptions);
                    return true;
                }
            }
            return false;
        }, 3000, 30);
        
        return appeared ? options : [];
    }
    
    selectOptionByValue(options, searchValues) {
        for (const option of options) {
            const optionText = option.textContent?.trim() || '';
            // 寬鬆匹配：檢查選項文字是否包含搜尋值的關鍵部分
            for (const searchValue of searchValues) {
                // 檢查完全匹配或部分匹配（例如 "DW2" 在 "DW2：平值8-隔日12" 中）
                if (optionText === searchValue || optionText.startsWith(searchValue + '：')) {
                    option.click();
                    return true;
                }
            }
        }
        return false;
    }
    
    
    async setCheckOutDate(dialog) {
        // 找到簽退日期的日曆按鈕（簽退日期輸入框是 disabled，只能透過日曆選擇）
        const calendarButtons = dialog.querySelectorAll('button[aria-label*="Open calendar"]');
        if (calendarButtons.length < 2) {
            throw new Error('找不到簽退日期日曆按鈕');
        }
        const calendarButton = calendarButtons[1]; // 第二個是簽退日期
        const checkOutInput = calendarButton
            .closest('mat-form-field, .mat-mdc-form-field, .mat-form-field')
            ?.querySelector('input');

        const workDate = this.getWorkDate(dialog);
        const tomorrow = new Date(workDate);
        tomorrow.setDate(tomorrow.getDate() + 1);

        // 構建目標日期字符串，格式如 "2025/08/02"（與日曆按鈕 aria-label 相同）
        const targetDateStr = this.formatDate(tomorrow);

        // 已經是隔日就不用再選
        if (checkOutInput && checkOutInput.value.trim() === targetDateStr) {
            return;
        }

        const findTargetButton = () => document.querySelector(`mat-calendar [aria-label="${targetDateStr}"]`);

        calendarButton.click();

        // 等待日曆展開且開啟動畫結束（約 120ms）
        // 動畫期間點日期雖會寫入值，但日曆會忽略關閉，導致原本每次都空等 2 秒逾時
        await this.waitForCondition(() => {
            const content = document.querySelector('mat-datepicker-content');
            return content !== null &&
                   document.querySelector('.mat-calendar-body') !== null &&
                   !content.classList.contains('ng-animating') &&
                   content.getAnimations({ subtree: true }).length === 0;
        }, 3000, 20);

        // 隔日在下個月，需要導航
        if (!findTargetButton()) {
            const nextMonthBtn = document.querySelector('button.mat-calendar-next-button');
            if (nextMonthBtn) {
                nextMonthBtn.click();
            }
            // 等待目標日期真正出現在日曆中
            await this.waitForCondition(() => findTargetButton() !== null, 2000, 20);
        }

        const targetButton = findTargetButton();
        if (!targetButton) {
            this.closeDatepicker();
            throw new Error(`找不到隔日日期按鈕: ${targetDateStr}`);
        }

        // 點擊隔日日期（動畫結束後點擊，日曆會自動關閉）
        targetButton.click();

        if (checkOutInput) {
            const applied = await this.waitForCondition(() => checkOutInput.value.trim() === targetDateStr, 1000, 20);
            if (!applied) {
                this.closeDatepicker();
                throw new Error(`簽退日期未成功設定為 ${targetDateStr}（目前為 ${checkOutInput.value}）`);
            }
        }

        // 等待日曆自動關閉；若仍未關閉則以 Escape 強制關閉
        const closed = await this.waitForCondition(() => !document.querySelector('mat-calendar'), 500, 20);
        if (!closed) {
            this.closeDatepicker();
            await this.waitForCondition(() => !document.querySelector('mat-calendar'), 1000, 20);
        }
    }

    closeDatepicker() {
        const content = document.querySelector('mat-datepicker-content');
        if (content) {
            content.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
        }
    }

    formatDate(date) {
        return `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`;
    }

    // 從簽到日期輸入框獲取工作日期
    getWorkDate(dialog) {
        const checkinDateInput = dialog.querySelector('input[disabled]');
        let workDateText = checkinDateInput ? (checkinDateInput.value || '').trim() : '';

        // 如果沒找到，從工作日顯示區域獲取
        if (!workDateText) {
            for (const elem of dialog.querySelectorAll('*')) {
                if (elem.children.length) continue;
                const text = (elem.textContent || '').trim();
                if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
                    workDateText = text.replace(/-/g, '/');
                    break;
                }
            }
        }

        if (workDateText && workDateText.includes('/')) {
            const [y, m, d] = workDateText.split('/').map(n => parseInt(n, 10));
            return new Date(y, m - 1, d);
        }
        // 備用方案：使用當前日期
        return new Date();
    }

    async waitForDialogWithValidation(timeout = 5000) {
        const startTime = Date.now();
        const dialogSelectors = ['[role="dialog"]', '.mat-dialog-container', '.modal-dialog', '[aria-modal="true"]'];
        
        while (Date.now() - startTime < timeout && this.checkRunning()) {
            for (const selector of dialogSelectors) {
                const dialog = document.querySelector(selector);
                if (dialog) {
                    const hasTitle = dialog.querySelector('h1, h2, h3, .mat-dialog-title, [role="heading"], .modal-title');
                    const hasContent = dialog.querySelector('form, .mat-dialog-content, .modal-body, .dialog-content');
                    const hasSelects = dialog.querySelectorAll('select, [role="combobox"]').length > 0;
                    
                    if ((hasTitle || hasContent) && hasSelects) {
                        // 等待班別 select 完全就緒（有選項）再回傳
                        await this.waitForCondition(() => {
                            const banBie = dialog.querySelector('select[aria-label="班別"]');
                            return banBie ? banBie.options.length > 0 : true;
                        }, 2000, 50);
                        return dialog;
                    }
                }
            }
            await this.sleep(50);
        }

        return null;
    }
    
    async waitForDialogCloseWithValidation() {
        const dialogClosed = await this.waitForCondition(() => {
            if (!this.checkRunning()) return true;
            return !document.querySelector('[role="dialog"]');
        }, 5000, 50);
        
        if (!dialogClosed && this.checkRunning()) {
            throw new Error('對話框未在預期時間內關閉');
        }
    }
    
    async ensureDialogClosed() {
        const dialog = document.querySelector('[role="dialog"]');
        if (dialog && this.checkRunning()) {
            let cancelButton = dialog.querySelector('button[mat-dialog-close]');
            
            if (!cancelButton) {
                const buttons = dialog.querySelectorAll('button');
                cancelButton = Array.from(buttons).find(btn => 
                    btn.textContent && btn.textContent.trim().includes('取消')
                );
            }
            
            if (cancelButton) {
                cancelButton.click();
            } else {
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
            }
            await this.waitForCondition(() => {
                return !document.querySelector('mat-dialog-container');
            }, 2000, 50);
        }
    }
    
    async submitForm(dialog) {
        if (!this.checkRunning()) return;
        
        try {
            // 確保只在打卡對話框內尋找送出按鈕，避免點擊頁面上方的"送出申請"按鈕
            // 在打卡對話框內尋找送出按鈕
            
            const buttons = dialog.querySelectorAll('button');
            let submitButton = null;
            
            // 優先查找包含"送出"文字但不包含"申請"的按鈕
            for (const btn of buttons) {
                const buttonText = btn.textContent ? btn.textContent.trim() : '';
                
                // 明確排除"送出申請"按鈕，只要"送出"按鈕
                if (buttonText === '送出') {
                    submitButton = btn;
                    // 找到對話框內的送出按鈕
                    break;
                } else if (buttonText === '確認' || buttonText === '提交' || buttonText === '儲存') {
                    submitButton = btn;
                    // 找到替代提交按鈕
                    break;
                }
            }
            
            if (!submitButton) {
                const availableButtons = Array.from(buttons).map(btn => 
                    `"${btn.textContent ? btn.textContent.trim() : '[空白]'}"`
                ).join(', ');
                throw new Error(`在對話框內找不到送出按鈕。可用按鈕: ${availableButtons}`);
            }
            
            // 檢查按鈕是否可點擊
            if (submitButton.disabled) {
                throw new Error('送出按鈕已停用');
            }
            
            // 確認這是對話框內的按鈕
            const isInsideDialog = dialog.contains(submitButton);
            if (!isInsideDialog) {
                throw new Error('找到的按鈕不在對話框內，安全起見拒絕點擊');
            }
            
            // 點擊對話框內的送出按鈕提交打卡資料
            this.clickSkippingDebounce(submitButton);
            
        } catch (error) {
            this.logMessage(`提交表單失敗: ${error.message}`, 'error');
            throw error;
        }
    }
    
    
    
    /**
     * 網站按鈕若帶 TlDebounceClick（點擊後延遲 1.5 秒才執行），交由頁面環境的 dialog-override.js 代為點擊並略過延遲。
     * dispatchEvent 為同步執行，若頁面腳本未處理（未設定標記）則退回一般點擊。
     */
    clickSkippingDebounce(button) {
        if (button.hasAttribute('tldebounceclick')) {
            button.removeAttribute('data-cch-fast-clicked');
            button.dispatchEvent(new CustomEvent('cch-autofill-fast-click', { bubbles: true }));
            if (button.getAttribute('data-cch-fast-clicked') === '1') {
                return;
            }
        }
        button.click();
    }

    sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
    
    /**
     * 智能等待 - 等待條件滿足而非固定時間
     * @param {Function} condition - 條件檢查函數，返回 true 表示條件滿足
     * @param {number} timeout - 最大等待時間（毫秒）
     * @param {number} interval - 檢查間隔（毫秒）
     * @returns {Promise<boolean>} 條件是否滿足
     */
    async waitForCondition(condition, timeout = 5000, interval = 100) {
        const startTime = Date.now();
        
        while (Date.now() - startTime < timeout && this.checkRunning()) {
            try {
                if (await condition()) return true;
            } catch {
                // 條件檢查失敗，繼續等待
            }
            await this.sleep(interval);
        }
        
        return false;
    }
    
    
    notifyComplete(success, error = null, isRemoval = false) {
        this.sendMessageSafely({
            type: 'AUTOFILL_COMPLETE',
            success: success,
            error: error,
            isRemoval: isRemoval
        });
    }
    
    logMessage(message, type = 'info') {
        // 當用戶停止執行時，除了關鍵訊息外，過濾所有日誌
        if (!this.isRunning && !message.includes('用戶停止執行')) {
            return;
        }
        
        this.sendMessageSafely({
            type: 'LOG_MESSAGE',
            message: message,
            messageType: type,
            timestamp: new Date().toLocaleTimeString()
        });
    }
    
    updateProgress(current, total) {
        this.sendMessageSafely({
            type: 'UPDATE_PROGRESS',
            current: current,
            total: total,
            percentage: Math.round((current / total) * 100)
        });
        
        // 同步執行進度到背景腳本
        this.saveExecutionProgress(current, total);
    }
    
    // 儲存執行進度到背景腳本
    async saveExecutionProgress(current, total) {
        try {
            await chrome.runtime.sendMessage({
                type: 'SAVE_EXECUTION_PROGRESS',
                data: {
                    current: current,
                    total: total,
                    currentIndex: this.currentIndex,
                    isRunning: this.isRunning,
                    isPaused: this.userStopped,
                    currentMode: this.currentMode,
                    workDays: this.workDays,
                    removeData: this.removeData,
                    timestamp: Date.now()
                }
            });
        } catch (error) {
            // 背景腳本通信失敗，不影響主要功能
        }
    }
    
    sendMessageSafely(message) {
        try {
            chrome.runtime.sendMessage(message, () => {
                // 檢查是否有錯誤
                if (chrome.runtime.lastError) {
                    // popup 已關閉或不存在，這是正常情況
                }
            });
        } catch {
            // 忽略通信錯誤 - popup 可能已關閉
        }
    }
}

// 初始化自動打卡處理器
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
        new AutoPunchInHandler();
    });
} else {
    new AutoPunchInHandler();
}

