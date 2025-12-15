// 引入必要的環境變數套件
require('dotenv').config();
const fs = require('fs');
// 引入 IOTA SDK 的核心功能
const { IotaClient, getFullnodeUrl } = require('@iota/iota-sdk/client');
const { Ed25519Keypair } = require('@iota/iota-sdk/keypairs/ed25519');
const txModule = require('@iota/iota-sdk/transactions');
// 兼容不同版本的 Transaction 寫法
const Transaction = txModule.Transaction || txModule.TransactionBlock;
const { decodeIotaPrivateKey } = require('@iota/iota-sdk/cryptography');

// ================= 設定區 (Constants) =================
// 指定連接的網路環境
const NETWORK = 'testnet';
// 本地儲存英雄與裝備資料的檔案名稱
const DB_FILE = 'hero_db.json';
// 遊戲合約的 Package ID (合約地址)
const PACKAGE_ID = '0xfdb0c3a3cb644df65a4d549be8e870f88e7f2a145c78982d573ee98b8b077487';
// 模組名稱
const MODULE_HERO = 'hero';
const MODULE_TOKEN = 'heroc_token';

// 遊戲中各個全局物件的 ID (國庫、戰鬥列表、隨機數產生器、時鐘)
const OBJ_TREASURY = '0xa68b556d3ce2988bdd034ecaffef46154598575c25ab3f2f4a20e08e010742dd';
const OBJ_FIGHT_LIST = '0xbd9a10bb3be28089929beaeff7cea7b65269fd1da6d2c62850a48a7bbdbd4b7c';
const OBJ_RANDOM = '0x8';
const OBJ_CLOCK = '0x6';

// 代幣類型與 IOTA 原生代幣類型
const HEROC_COIN_TYPE = `${PACKAGE_ID}::${MODULE_TOKEN}::HEROC_TOKEN`;
const IOTA_TYPE = '0x2::iota::IOTA';

// 購買一隻英雄的價格與交易 Gas 預算
const PRICE_HERO = 50_000_000_000n; 
const GAS_BUDGET = 500_000_000;

// ★★★ V44 版本特定設定 ★★★
// 同時並發的戰鬥執行緒數量 (越高越快，但也越吃資源)
const MAX_CONCURRENT = 500; 
// 篩選出的菁英裝備數量 (只使用最強的前 500 件裝備)
const MAX_ACTIVE_GEAR = 500; 
// 資金達到多少隻英雄的價格就開始購買 (1 = 有錢就買)
const RECRUIT_THRESHOLD = 1; 
// 單筆交易中批量購買的英雄數量 (受限於 Gas Limit，勿超過 15)
const BATCH_SIZE = 15; 
// 同步鏈上資料時的並發請求數
const SYNC_CONCURRENCY = 50;    

// 初始化 IOTA 客戶端
const client = new IotaClient({ url: getFullnodeUrl(NETWORK) });

// 從環境變數讀取私鑰並產生 Keypair
function getKeypair() {
    const privKey = process.env.SECRET_KEY;
    if (!privKey) throw new Error("缺少 SECRET_KEY");
    // 判斷私鑰格式是 bech32 (以 iotaprivkey 開頭) 還是 hex 格式
    if (privKey.startsWith('iotaprivkey') || privKey.startsWith('suiprivkey')) {
        const { secretKey } = decodeIotaPrivateKey(privKey);
        return Ed25519Keypair.fromSecretKey(secretKey);
    } else {
        return Ed25519Keypair.fromSecretKey(Uint8Array.from(Buffer.from(privKey.replace('0x', ''), 'hex')));
    }
}
const keypair = getKeypair();
const ADDRESS = keypair.toIotaAddress();
// 輔助函式：暫停執行 (毫秒)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ================= 資源管理器 (菁英裝備池) =================
// 這個類別負責管理「公用裝備」，讓所有英雄輪流借用最強的劍與盾
class EquipmentManager {
    constructor(swords, shields) {
        // 將裝備標記為閒置狀態 (inUse: false) 並計算數值
        this.swords = swords.map(s => ({ id: s.data.objectId, inUse: false, power: getPower(s) }));
        this.shields = shields.map(s => ({ id: s.data.objectId, inUse: false, power: getPower(s) }));
        console.log(`🛡️ 菁英裝備池建立: 劍 ${this.swords.length} / 盾 ${this.shields.length}`);
    }

    // 借出裝備：尋找當前沒人用的劍與盾
    borrow() {
        const freeSword = this.swords.find(s => !s.inUse);
        const freeShield = this.shields.find(s => !s.inUse);
        if (freeSword && freeShield) {
            freeSword.inUse = true;
            freeShield.inUse = true;
            return { swordId: freeSword.id, shieldId: freeShield.id };
        }
        return null; // 沒有可用裝備
    }

    // 歸還裝備：將裝備狀態設回閒置
    returnBack(swordId, shieldId) {
        const s = this.swords.find(x => x.id === swordId);
        if (s) s.inUse = false;
        const sh = this.shields.find(x => x.id === shieldId);
        if (sh) sh.inUse = false;
    }
}

// 解析裝備數值的輔助函式
function getPower(item) {
    if (item.data && item.data.content && item.data.content.fields) {
        return Number(item.data.content.fields.power || 0);
    }
    return 0;
}

// ================= 資料庫邏輯 (檔案存取) =================
let isSaving = false;
// 非同步寫入 DB 檔案，避免頻繁 I/O 導致阻塞
function saveDBAsync(data) {
    if (isSaving) return; 
    isSaving = true;
    const jsonStr = JSON.stringify(data, null, 2);
    fs.writeFile(DB_FILE, jsonStr, 'utf8', (err) => {
        isSaving = false;
        if (err) console.error("⚠️ 背景存檔失敗:", err.message);
    });
}

// 讀取本地 DB，如果不存在則執行全掃描
async function loadOrFetchDB() {
    if (fs.existsSync(DB_FILE)) {
        console.log(`📂 讀取本地資料庫...`);
        return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    }
    return await fullScanAndSave();
}

// 執行鏈上全掃描，抓取所有英雄與裝備
async function fullScanAndSave() {
    console.log(`🌐 執行二階段極速掃描...`);
    const data = { heroes: [], swords: [], shields: [] };
    
    console.log(`   🔸 掃描英雄...`);
    const heroIds = await fetchAllIds(`${PACKAGE_ID}::${MODULE_HERO}::Hero`, "Hero");
    data.heroes = await fetchDetailsParallel(heroIds); // 並行抓取詳細資料

    console.log(`   🔸 掃描裝備...`);
    const swordIds = await fetchAllIds(`${PACKAGE_ID}::${MODULE_HERO}::Sword`, "Sword");
    const shieldIds = await fetchAllIds(`${PACKAGE_ID}::${MODULE_HERO}::Shield`, "Shield");

    console.log(`   🔸 下載裝備數值...`);
    const allSwords = await fetchDetailsParallel(swordIds);
    const allShields = await fetchDetailsParallel(shieldIds);
    
    // 根據數值排序，只保留最強的 MAX_ACTIVE_GEAR 數量
    console.log(`   🔸 篩選菁英裝備 (Top ${MAX_ACTIVE_GEAR})...`);
    data.swords = allSwords.sort((a, b) => getPower(b) - getPower(a)).slice(0, MAX_ACTIVE_GEAR);
    data.shields = allShields.sort((a, b) => getPower(b) - getPower(a)).slice(0, MAX_ACTIVE_GEAR);

    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
    console.log(`💾 重建完成: ${data.heroes.length} 英雄`);
    return data;
}

// 分頁抓取該帳號擁有的所有特定類型物件 ID
async function fetchAllIds(structType, label = "Item") {
    let ids = [];
    let cursor = null;
    let hasNext = true;
    while (hasNext) {
        try {
            const res = await client.getOwnedObjects({
                owner: ADDRESS,
                filter: { StructType: structType },
                options: { showContent: false, showType: true },
                cursor, limit: 50
            });
            if (res.data) ids.push(...res.data.map(o => o.data.objectId));
            cursor = res.nextCursor;
            hasNext = res.hasNextPage;
            // 每 1000 筆顯示一次進度
            if(ids.length % 1000 === 0) process.stdout.write(`\r      ${label}: ${ids.length}... `);
            if (!cursor) break;
        } catch (e) { await sleep(1000); }
    }
    console.log(`\r      ${label} 掃描完成: ${ids.length}          `);
    return ids;
}

// 並行批量抓取物件詳細內容 (解決 RPC 速率限制問題)
async function fetchDetailsParallel(allIds) {
    const chunkSize = 50; // 每次請求 50 個物件
    let requestChunks = [];
    for (let i = 0; i < allIds.length; i += chunkSize) requestChunks.push(allIds.slice(i, i + chunkSize));

    let results = [];
    let processed = 0;
    const total = allIds.length;

    // 控制並發數 (SYNC_CONCURRENCY)
    for (let i = 0; i < requestChunks.length; i += SYNC_CONCURRENCY) {
        const currentBatch = requestChunks.slice(i, i + SYNC_CONCURRENCY);
        const promises = currentBatch.map(async (chunkIds) => {
            try { return await client.multiGetObjects({ ids: chunkIds, options: { showContent: true, showType: true } }); } catch (e) { return []; }
        });

        const batchResults = await Promise.all(promises);
        batchResults.forEach(res => {
            if (res && Array.isArray(res)) res.forEach(item => { if (item.data) results.push(item); });
        });
        processed += (currentBatch.length * chunkSize);
        process.stdout.write(`\r      進度: ${Math.min(processed, total)} / ${total}... `);
    }
    console.log("✅");
    return results;
}

// 將新買到的英雄加入資料庫
async function appendNewHeroes(dbData, newHeroIds) {
    if (!newHeroIds || newHeroIds.length === 0) return;
    const newHeroes = await fetchDetailsParallel(newHeroIds);
    dbData.heroes.push(...newHeroes);
    saveDBAsync(dbData);
    console.log(`\n📥 [召喚師] +${newHeroIds.length} 新兵入列! (總軍力: ${dbData.heroes.length})`);
}

// 同步所有英雄的狀態 (主要用於更新冷卻時間等資訊)
async function syncAllHeroStates(dbData) {
    if (dbData.heroes.length === 0) return;
    const allIds = dbData.heroes.map(h => h.data.objectId);
    const updatedHeroes = await fetchDetailsParallel(allIds);
    // 只有當成功抓取的數量足夠多時才更新，避免資料遺失
    if (updatedHeroes.length > dbData.heroes.length * 0.95) {
        dbData.heroes = updatedHeroes;
        saveDBAsync(dbData); 
    }
}

// ================= 戰鬥通道 (Combat Lane) =================
// 每個 Lane 代表一個獨立的執行緒，擁有自己專屬的 Gas Coin 以避免交易衝突
class CombatLane {
    constructor(id) {
        this.id = id;
        this.gasCoin = null; // 該通道專用的 Gas Coin
    }
    // 發送交易的核心邏輯，包含重試機制
    async sendTx(buildTxCallback) {
        let retry = 3;
        while (retry > 0) {
            try {
                const tx = buildTxCallback();
                // 指定 Gas Coin
                tx.setGasPayment([{ objectId: this.gasCoin.coinObjectId, version: this.gasCoin.version, digest: this.gasCoin.digest }]);
                tx.setGasBudget(GAS_BUDGET);
                try {
                    // 嘗試獲取當前 Gas 價格，若失敗則用默認值
                    const rgp = await client.getReferenceGasPrice().catch(()=>1000); 
                    if(rgp) tx.setGasPrice(BigInt(rgp));
                } catch(e){}

                let res;
                // 根據 SDK 版本選擇執行方法
                if (client.signAndExecuteTransaction) {
                    res = await client.signAndExecuteTransaction({ signer: keypair, transaction: tx, options: { showEffects: true } });
                } else {
                    res = await client.signAndExecuteTransactionBlock({ signer: keypair, transactionBlock: tx, options: { showEffects: true } });
                }

                // 交易成功後，更新 Gas Coin 的 version (因為餘額變動了，version 會變)
                if (res.effects && res.effects.gasObject) {
                    this.gasCoin.version = res.effects.gasObject.reference.version;
                    this.gasCoin.digest = res.effects.gasObject.reference.digest;
                }
                return { success: true, digest: res.digest, effects: res.effects };
            } catch (e) {
                const msg = e.message || "";
                // 處理常見的 Object Locked 錯誤 (重試)
                if (msg.includes('locked') || msg.includes('reserved') || msg.includes('TooMany') || msg.includes('Mismatch')) {
                    try {
                        // 重新抓取 Gas Coin 的最新狀態
                        const refresh = await client.getObject({ id: this.gasCoin.coinObjectId });
                        if(refresh.data) {
                            this.gasCoin.version = refresh.data.version;
                            this.gasCoin.digest = refresh.data.digest;
                        }
                    } catch(err){}
                    await sleep(1000 + Math.random() * 500);
                    retry--;
                } else {
                    return { success: false, error: msg };
                }
            }
        }
        return { success: false, error: "Retry limit" };
    }
}

// ================= 戰鬥邏輯 =================
// 處理單隻英雄的攻擊任務
async function processHeroTask(lane, hero, equipManager, currentEpoch, stats) {
    const heroId = hero.data.objectId;
    const fields = hero.data.content.fields;

    // 檢查：如果這隻英雄在這個 Epoch 已經攻擊過且次數用盡，則跳過
    if (Number(fields.latest_attack_epoch) === currentEpoch && Number(fields.attack_times) >= 3) {
        stats.skipped++;
        return;
    }

    // 從池子借裝備
    const equipment = equipManager.borrow();
    if (!equipment) return; // 沒裝備就先不做事

    // 防卡死機制：檢查英雄身上是否已經有裝備 (非正常狀態)，若有則先卸下
    const isStuck = (fields.sword && fields.sword.fields) || (fields.shield && fields.shield.fields);
    if (isStuck) {
        stats.stuck++;
        await lane.sendTx(() => {
            const tx = new Transaction();
            tx.moveCall({ target: `${PACKAGE_ID}::${MODULE_HERO}::unwrapItems`, arguments: [tx.object(heroId)] });
            return tx;
        });
    }

    // 發送核心戰鬥交易：穿裝備 -> 打王
    const res = await lane.sendTx(() => {
        const tx = new Transaction();
        tx.moveCall({ target: `${PACKAGE_ID}::${MODULE_HERO}::equip_sword`, arguments: [tx.object(heroId), tx.object(equipment.swordId)] });
        tx.moveCall({ target: `${PACKAGE_ID}::${MODULE_HERO}::equip_shield`, arguments: [tx.object(heroId), tx.object(equipment.shieldId)] });
        tx.moveCall({ 
            target: `${PACKAGE_ID}::${MODULE_HERO}::attack_the_boss`, 
            arguments: [tx.object(OBJ_CLOCK), tx.object(OBJ_RANDOM), tx.object(OBJ_TREASURY), tx.object(heroId), tx.object(OBJ_FIGHT_LIST)] 
        });
        return tx;
    });

    // 戰鬥結束，卸下裝備
    await lane.sendTx(() => {
        const tx = new Transaction();
        tx.moveCall({ target: `${PACKAGE_ID}::${MODULE_HERO}::unwrapItems`, arguments: [tx.object(heroId)] });
        return tx;
    });

    // 將裝備歸還給資源池
    equipManager.returnBack(equipment.swordId, equipment.shieldId);

    if (res.success) {
        process.stdout.write(`.`); 
        stats.attacked++;
    }
}

// ================= ★ V44 All-In 召喚師 (自動買兵) ★ =================
//我先保留一下OAO 之後更新，不過有我其他代碼要超車就很簡單QAQ 因為我DB炸了

//刪掉囉這裡

// ================= 哨兵模式 (等待換日) =================
// 當所有英雄都攻擊完畢後，執行此函式等待下一個 Epoch
async function waitForNextEpoch(currentEpoch) {
    console.log(`\n🌙 [哨兵模式] Epoch ${currentEpoch} 任務全清。監控鏈上狀態中...`);
    process.stdout.write("   ⏳ 等待換日: ");
    
    while(true) {
        try {
            // 查詢鏈上最新狀態
            const state = await client.getLatestIotaSystemState();
            const newEpoch = Number(state.epoch);
            
            // 如果鏈上 Epoch 大於當前 Epoch，代表新的一天開始了
            if (newEpoch > currentEpoch) {
                console.log(`\n\n🌞 黎明升起！Epoch 更新 (${currentEpoch} -> ${newEpoch})！全員進攻！`);
                return newEpoch;
            }
            process.stdout.write(".");
            await sleep(5000); // 每 5 秒檢查一次
        } catch(e) { await sleep(5000); }
    }
}

// ================= 主程式進入點 =================
async function runBot() {
    console.log(`🚀 V44 菁英暴兵版 (All-In 召喚模式)`);
    
    // 初始化資料庫
    let dbData = await loadOrFetchDB();
    if (dbData.swords.length === 0) throw new Error("沒裝備！");

    // 建立裝備管理器
    const equipManager = new EquipmentManager(dbData.swords, dbData.shields);

    // 計算需要的通道總數 (戰鬥並發數 + 1 個召喚師)
    const totalLanesNeeded = MAX_CONCURRENT + 1; 
    const lanes = Array.from({ length: totalLanesNeeded }, (_, i) => new CombatLane(i));
    
    // === 分配 Gas Coin ===
    process.stdout.write("   分配 Gas... ");
    let gasCoins = [];
    let cursor = null;
    // 抓取足夠多的 IOTA Coin 來當作 Gas 費
    do {
        const res = await client.getCoins({ owner: ADDRESS, coinType: IOTA_TYPE, cursor, limit: 100 });
        gasCoins.push(...res.data);
        cursor = res.nextCursor;
        if (gasCoins.length >= totalLanesNeeded + 10) break; 
    } while (cursor);
    
    // 篩選餘額大於 0.02 IOTA 的 Coin
    const validGas = gasCoins.filter(c => BigInt(c.balance) > 20_000_000n).sort((a,b) => Number(b.balance) - Number(a.balance));
    
    // 如果 Gas Coin 不夠分，就縮減戰鬥並發數
    if(validGas.length < totalLanesNeeded) {
        console.warn(`⚠️ Gas 不足，將縮減戰鬥併發數。`);
        lanes.splice(validGas.length);
    }
    
    // 將 Gas Coin 分配給每個 Lane
    for(let i=0; i<lanes.length; i++) lanes[i].gasCoin = validGas[i];
    
    const recruiterLane = lanes[0]; // 第一條通道給召喚師
    const combatLanes = lanes.slice(1); // 剩下的給戰鬥組

    console.log(`✅ 啟用 ${combatLanes.length} 戰鬥通道 + 1 召喚通道`);

    // 啟動 All-In 召喚師 (在背景執行)
    runRecruiter(recruiterLane, dbData);

    // === 主戰鬥迴圈 ===
    while (true) {
        console.log('\n--- 🔄 新回合 (戰鬥組) ---');
        // 同步英雄狀態 (檢查冷卻)
        await syncAllHeroStates(dbData);
        
        const currentEpoch = Number((await client.getLatestIotaSystemState()).epoch);
        // 打亂英雄順序，避免每次都同一批先打
        const jobQueue = [...dbData.heroes].sort(() => 0.5 - Math.random());
        console.log(`🔥 任務隊列：${jobQueue.length} 隻 (菁英裝輪替中) | Epoch: ${currentEpoch}`);

        let heroIndex = 0;
        let stats = { attacked: 0, skipped: 0, stuck: 0 }; 

        // 定義工作函數：每個 Lane 會不斷從佇列中領取英雄去攻擊
        const worker = async (lane) => {
            while (heroIndex < jobQueue.length) {
                const currentIndex = heroIndex++;
                if (currentIndex >= jobQueue.length) break;
                await processHeroTask(lane, jobQueue[currentIndex], equipManager, currentEpoch, stats);
            }
        };
        
        // 啟動所有戰鬥 Lane
        await Promise.all(combatLanes.map(lane => worker(lane)));

        console.log(`\n📊 結算: 攻${stats.attacked} / 跳${stats.skipped} / 卡${stats.stuck}`);

        // 如果全部英雄都處理完畢 (沒人攻擊、沒人卡住、全部都已跳過)，則進入等待模式
        if (stats.attacked === 0 && stats.stuck === 0 && stats.skipped === jobQueue.length) {
            await waitForNextEpoch(currentEpoch);
        } else {
            // 否則稍微休息一下繼續下一輪 (可能有漏網之魚)
            await sleep(100);
        }
    }
}

runBot();