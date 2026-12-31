const pool = require("../config/database");
const AppError = require("../errors/AppError");
const { lockAccountInOrder } = require("../repository/transfer.repository");
const accountRepository = require("../repository/account.repository");
const { createLedgerEntry } = require("../repository/ledger.repository");
const transactionRepository = require("../repository/transaction.repository");
const idempotencyRepository = require("../repository/idempotency.repository");
const { createRequestHash } = require("../utils/request_hash");
const { createAuditLog } = require("../repository/audit.repository");


const transferMoney = async (userId, fromAccountId, toAccountId, amount, idempotencyKey) => {


    if (fromAccountId === toAccountId) {
        throw new AppError("Source & Destination account must be different! ", 400);
    }

    if (!Number.isFinite(amount) || amount <= 0) {
        throw new AppError("Amount must be greater than zero", 400);
    }

    if (!Number.isInteger(amount * 100)) {
        throw new AppError("Amount can have at most 2 decimal places", 400);
    }

    const amountPaise = Math.round(amount * 100);

    const createHash = createRequestHash(fromAccountId, toAccountId, amountPaise);

    const client = await pool.connect();

    try {

        await client.query("BEGIN");

           // Verify that the sender owns the source account
        const ownedAccount = await accountRepository.findAccountByIdAndUserId(
            client,
            fromAccountId,
            userId
        );

        if (!ownedAccount) {
            throw new AppError("You are not authorized to transfer from this account", 403);
        }


        const existingKey = await idempotencyRepository.getKey(client, idempotencyKey);

        if (existingKey) {

            if (existingKey.request_hash !== createHash) {
                throw new AppError("Idempotency was  already used with different request parameter", 409);
            }


            if (existingKey.status === "COMPLETED") {
                await client.query("COMMIT");
                return existingKey.response;
            }

            if (existingKey.status === "PENDING") {
                throw new AppError("Transfer is already being processed", 409);
            }
        }

        if (existingKey === null) {
            await idempotencyRepository.createKey(client, idempotencyKey, createHash);
        }

        const { firstAccount, secondAccount } = await lockAccountInOrder(
            client, fromAccountId, toAccountId
        );

        if (!firstAccount || !secondAccount) {
            throw new AppError("one or both accounts not found!", 404);
        }

        const fromAccount = fromAccountId === firstAccount.id ? firstAccount : secondAccount;
        const toAccount = toAccountId === firstAccount.id ? firstAccount : secondAccount;

    

        if (fromAccount.balance_paise < amountPaise) {
            throw new AppError("Insufficient balance", 400);
        }

        /* await client.query(
             `
                 UPDATE accounts
                 SET balance_paise = balance_paise - $1
                 WHERE id = $2
             `,
             [amountPaise, fromAccount.id]
         );
 
         await client.query(
             `
                 UPDATE accounts
                 SET balance_paise = balance_paise + $1
                 WHERE id = $2
             `,
             [amountPaise, toAccount.id]
         ); */

        await accountRepository.updateBalance(client, fromAccount.id, -amountPaise);
        await accountRepository.updateBalance(client, toAccount.id, amountPaise);


        const reference = `TXN_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;


        /* const transactionResult = await client.query(
             `
                 INSERT INTO transactions(
                     reference,
                     type,
                     amount_paise,
                     currency,
                     status
                 )
                 VALUES ($1, $2, $3, $4, $5)
                 RETURNING id
             `,
 
             [reference, "TRANSFER", amountPaise, "INR", "COMPLETED"]
         );
          */


        const transaction = await transactionRepository.createTransaction(client, reference, fromAccountId, toAccountId, amountPaise);
        const transactionId = transaction.id;

        /* await client.query(
             `
                 INSERT INTO ledger_entries(
                     transaction_id,
                     account_id,
                     entry_type,
                     amount_paise
                 )
                 VALUES($1, $2, $3, $4)
 
             `,
             [transactionId, fromAccount.id, "DEBIT",amountPaise]
         );
 
         await client.query(
             `
                 INSERT INTO ledger_entries(
                     transaction_id,
                     account_id,
                     entry_type,
                     amount_paise
                 )
                 VALUES($1, $2, $3, $4)
             `,
             [transactionId, toAccount.id, "CREDIT", amountPaise]
         ); */

        await createLedgerEntry(client, transactionId, fromAccountId, "DEBIT", amountPaise);
        await createLedgerEntry(client, transactionId, toAccountId, "CREDIT", amountPaise);

        await createAuditLog(client, {
            userId: userId,
            action: "TRANSFER_CREATED",
            entityType: "TRANSACTION",
            entityId: transactionId,
            metaData: {
                fromAccountId,
                toAccountId,
                amountPaise,
                status: "SUCCESS"
            }

        });

        const response = {
            transactionId,
            reference,
            status: "COMPLETED",

        }

        await idempotencyRepository.markedCompleted(client, idempotencyKey, response);

        await client.query("COMMIT");

        return {
            transactionId,
            reference,
            status: "COMPLETED"
        };
    }
    catch (error) {
        await client.query("ROLLBACK");

        throw error;

    }
    finally {
        client.release();
    };

}

const getTransaction = async (pool, transactionId) => {
    const client = await pool.connect();

    try {
        const transaction = await transactionRepository.getTransactionById(client, transactionId);

        if (!transaction) {
            throw new AppError("Transaction not found", 404);
        }

        return transaction;
    }
    finally {
        client.release();
    }
}


const getTransactionsByAccount = async (pool, accountId, page, limit, filters) => {

    const offset = (page - 1) * limit;
    const client = await pool.connect();

    try {
        const transactions = await transactionRepository.getTransactionsByAccount(client, accountId, limit, offset, filters);

        return transactions;
    }
    finally {
        client.release();
    }
}

module.exports = {
    transferMoney,
    getTransaction,
    getTransactionsByAccount
};