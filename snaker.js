require('dotenv').config();
const { IotaClient, getFullnodeUrl } = require('@iota/iota-sdk/client');
const { Ed25519Keypair } = require('@iota/iota-sdk/keypairs/ed25519');
const { Transaction } = require('@iota/iota-sdk/transactions');

// --- 設定區 ---
const MY_PRIVATE_KEY = process.env.PRIVATE_KEY;

// 填入你要合併的 Coin Type
// 如果是 IOTA 原生幣請填: '0x2::iota::IOTA'
// 如果是其他 Token 請填: '0x...::module::COIN_NAME'
const TARGET_COIN_TYPE = '0xfdb0c3a3cb644df65a4d549be8e870f88e7f2a145c78982d573ee98b8b077487::heroc_token::HEROC_TOKEN'; 
// 合約參數(0x6fe97e1f66668575c6fdcaec8fbead93a0462a3436b2e7de65c468c9be5069e7
const PACKAGE_ID = '0xfdb0c3a3cb644df65a4d549be8e870f88e7f2a145c78982d573ee98b8b077487';
const MODULE_TOKEN = 'heroc_token';
const HEROC_COIN_TYPE = `${PACKAGE_ID}::${MODULE_TOKEN}::HEROC_TOKEN`;

// 每次吞噬的數量 (建議 50~100，太大容易超時)
const BATCH_LIMIT = 100; 

// --- 輔助函式: 睡覺用 ---
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function snakeMergeLoop() {
    console.log("🐍 貪食蛇合併計畫啟動 (Snake Merge Loop)...");

    if (!MY_PRIVATE_KEY) {
        console.error("❌ 找不到私鑰，請檢查 .env 檔案！");
        return;
    }

    const client = new IotaClient({ url: getFullnodeUrl('testnet') });
    const keypair = Ed25519Keypair.fromSecretKey(MY_PRIVATE_KEY);
    const address = keypair.toIotaAddress();
    console.log(`👤 操作帳戶: ${address}`);
    console.log(`🎯 目標代幣: ${TARGET_COIN_TYPE}`);

    let round = 0;

    // --- 貪食蛇迴圈開始 ---
    while (true) {
        round++;
        try {
            // 1. 抓取前 N 個硬幣 (不需要 cursor，因為舊的被合併後，新的會補到前面)
            const res = await client.getCoins({ 
                owner: address, 
                coinType: TARGET_COIN_TYPE, 
                limit: BATCH_LIMIT 
            });

            const coins = res.data;

            // --- 判斷結束條件 ---
            if (coins.length === 0) {
                console.log(`\n🎉 錢包已空！沒有發現目標代幣。`);
                break;
            }

            if (coins.length === 1) {
                console.log(`\n✅ 合併完成！只剩下一顆巨大的金幣 (ID: ${coins[0].coinObjectId.slice(0,6)}...)。`);
                break;
            }

            // --- 準備合併數據 ---
            // 排序：餘額大到小 (確保主幣是最大那顆)
            coins.sort((a, b) => Number(BigInt(b.balance) - BigInt(a.balance)));
            
            // 特別處理：如果是合併 IOTA (Native Coin)，我們必須保留一顆用來付 Gas
            // 如果所有幣都被選入合併，Gas Payment 可能會失敗
            let primaryCoin, victims;

            if (TARGET_COIN_TYPE === '0x2::iota::IOTA') {
                // 如果是 IOTA，我們保留清單中最大的一顆不動(當作 Gas 錢包或未來的存錢筒)，
                // 用第二大的當作這次合併的主體，吃掉剩下的小幣
                // 這樣可以避免 "Coin used for gas is also used in transaction" 的錯誤
                if (coins.length < 3) {
                    console.log(`\n✅ IOTA 數量稀少 (${coins.length} 顆)，保留作為 Gas 使用，停止合併。`);
                    break;
                }
                // [0]最大(不動), [1]老二(變蛇頭), [2...]小弟(被吃)
                primaryCoin = coins[1];
                victims = coins.slice(2);
            } else {
                // 如果是其他 Token，最大那顆當蛇頭，其他全部吃掉
                primaryCoin = coins[0];
                victims = coins.slice(1);
            }

            // 計算這回合的價值 (僅供顯示)
            const totalValue = victims.reduce((sum, c) => sum + BigInt(c.balance), BigInt(primaryCoin.balance));
            
            process.stdout.write(`\n[Round ${round}] 發現 ${coins.length} 顆 | 🐍 蛇頭: ${primaryCoin.coinObjectId.slice(0,6)}... 吃掉 ${victims.length} 顆小幣... `);

            // --- 建構交易 ---
            const tx = new Transaction();
            
            // 設定 Gas 預算 (根據網路狀況調整)
            tx.setGasBudget(50_000_000); // 0.05 IOTA

            // 執行合併指令
            const primaryObj = tx.object(primaryCoin.coinObjectId);
            const victimObjs = victims.map(c => tx.object(c.coinObjectId));
            
            tx.mergeCoins(primaryObj, victimObjs);

            // --- 發送交易 ---
            const result = await client.signAndExecuteTransaction({
                signer: keypair,
                transaction: tx,
                options: { showEffects: true }
            });

            if (result.effects.status.status === 'success') {
                process.stdout.write(`✅ 成功`);
            } else {
                process.stdout.write(`❌ 失敗: ${result.effects.status.error}`);
                // 失敗通常是因為還沒同步，休息久一點
                await sleep(2000);
            }

            // 休息一下，避免 RPC 過熱 (IOTA Testnet 有時會擋太快的請求)
            await sleep(1000); 

        } catch (e) {
            console.error(`\n❌ 發生錯誤 (重試中): ${e.message}`);
            // 遇到錯誤多休息一下再試
            await sleep(3000);
        }
    }
}

snakeMergeLoop();