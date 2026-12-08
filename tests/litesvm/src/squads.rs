//! Squads v4 wire sizes (review P1-H1: every admin instruction must fit a
//! transaction a Squads v4 multisig can carry).
//!
//! The admin is a Squads v4 vault PDA (PLAN.md "Safety"). A proposal reaches
//! the chain through `vault_transaction_create`, whose instruction data carries
//! the whole inner message, so THAT transaction must fit one 1,232-byte packet.
//! The Squads program is not dumped into this VM, so the size is computed, not
//! executed, from the layout of Squads-Protocol/v4 @ `887627b3` (the commit
//! spikes/phoenix/NOTES.md §1 decoded the multisig layout with):
//! - `programs/squads_multisig_program/src/lib.rs`: program id
//!   `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`; at this commit there is no
//!   transaction-buffer instruction, so a message larger than one packet cannot
//!   be proposed at all;
//! - `instructions/vault_transaction_create.rs`: accounts `multisig` (w),
//!   `transaction` (w, PDA `["multisig", multisig, "transaction", index LE]`),
//!   `creator` (s), `rent_payer` (s, w), `system_program`; args
//!   `VaultTransactionCreateArgs { vault_index: u8, ephemeral_signers: u8,
//!   transaction_message: Vec<u8>, memo: Option<String> }`; the message is a
//!   `TransactionMessage { num_signers: u8, num_writable_signers: u8,
//!   num_writable_non_signers: u8, account_keys: SmallVec<u8, Pubkey>,
//!   instructions: SmallVec<u8, CompiledInstruction>, address_table_lookups:
//!   SmallVec<u8, MessageAddressTableLookup> }`, with `CompiledInstruction {
//!   program_id_index: u8, account_indexes: SmallVec<u8, u8>, data:
//!   SmallVec<u16, u8> }`;
//! - `utils/small_vec.rs`: a `SmallVec<L, T>` is an `L` length prefix plus the
//!   elements;
//! - `state/seeds.rs`: vault PDA `["multisig", multisig, "vault", index u8]`.
//!
//! The member who creates the proposal is also the fee payer and rent payer.
//!
//! Since 2026-12-07 the sizes are also executed: `tests/squads.rs` runs the mainnet Squads ELF
//! (dumped by `scripts/dump_squads.py`, deploy slot 302,582,236) and the transactions it accepts
//! are exactly `proposal_size`. That deployed build is newer than `887627b3`: its ELF also has
//! `TransactionBufferCreate` / `TransactionBufferExtend` / `VaultTransactionCreateFromBuffer`,
//! so a message over one packet could go through a buffer; every Airbag admin instruction fits
//! one packet anyway.

use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_message::Message;
use solana_signer::Signer;

use crate::env::*;

pub const SQUADS_V4: Address = Address::from_str_const("SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf");

/// A throwaway Squads multisig: its PDA, its vault 0 and one member.
pub struct Squads {
    pub multisig: Address,
    pub vault: Address,
    pub member: Address,
}

impl Squads {
    pub fn new(label: &str) -> Squads {
        let create_key = kp(&format!("squads-create/{label}")).pubkey();
        let multisig = pda(&[b"multisig", b"multisig", create_key.as_ref()], &SQUADS_V4);
        let vault = pda(&[b"multisig", multisig.as_ref(), b"vault", &[0u8]], &SQUADS_V4);
        Squads { multisig, vault, member: kp(&format!("squads-member/{label}")).pubkey() }
    }

    /// Squads `TransactionMessage` bytes for `ixs` executed by the vault
    /// (the vault is the only signer; keys ordered writable signers, readonly
    /// signers, writable non-signers, readonly non-signers, as the Squads SDK
    /// compiles them).
    pub fn transaction_message(&self, ixs: &[Instruction]) -> Vec<u8> {
        let mut metas: Vec<AccountMeta> = Vec::new();
        let mut add = |m: AccountMeta| match metas.iter_mut().find(|x| x.pubkey == m.pubkey) {
            Some(x) => {
                x.is_signer |= m.is_signer;
                x.is_writable |= m.is_writable;
            }
            None => metas.push(m),
        };
        for i in ixs {
            for m in &i.accounts {
                add(m.clone());
            }
            add(AccountMeta::new_readonly(i.program_id, false));
        }
        let rank = |m: &AccountMeta| match (m.is_signer, m.is_writable) {
            (true, true) => 0,
            (true, false) => 1,
            (false, true) => 2,
            (false, false) => 3,
        };
        metas.sort_by_key(rank);
        let n_signers = metas.iter().filter(|m| m.is_signer).count();
        assert!(metas.iter().filter(|m| m.is_signer).all(|m| m.pubkey == self.vault), "the vault must be the only inner signer");
        let mut out = vec![
            n_signers as u8,
            metas.iter().filter(|m| m.is_signer && m.is_writable).count() as u8,
            metas.iter().filter(|m| !m.is_signer && m.is_writable).count() as u8,
        ];
        out.push(u8::try_from(metas.len()).expect("<= 255 keys"));
        for m in &metas {
            out.extend_from_slice(m.pubkey.as_ref());
        }
        let idx = |k: &Address| metas.iter().position(|m| m.pubkey == *k).unwrap() as u8;
        out.push(ixs.len() as u8);
        for i in ixs {
            out.push(idx(&i.program_id));
            out.push(i.accounts.len() as u8);
            for m in &i.accounts {
                out.push(idx(&m.pubkey));
            }
            out.extend_from_slice(&u16::try_from(i.data.len()).expect("<= 65,535 B").to_le_bytes());
            out.extend_from_slice(&i.data);
        }
        out.push(0); // no address table lookups
        out
    }

    /// The `vault_transaction_create` instruction proposing `ixs`.
    pub fn vault_transaction_create(&self, ixs: &[Instruction]) -> Instruction {
        let msg = self.transaction_message(ixs);
        let transaction = pda(&[b"multisig", self.multisig.as_ref(), b"transaction", &1u64.to_le_bytes()], &SQUADS_V4);
        let mut data = disc("vault_transaction_create").to_vec();
        data.push(0); // vault_index
        data.push(0); // ephemeral_signers
        data.extend_from_slice(&(msg.len() as u32).to_le_bytes());
        data.extend_from_slice(&msg);
        data.push(0); // memo: None
        Instruction {
            program_id: SQUADS_V4,
            accounts: vec![
                AccountMeta::new(self.multisig, false),
                AccountMeta::new(transaction, false),
                AccountMeta::new_readonly(self.member, true),
                AccountMeta::new(self.member, true),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
            data,
        }
    }

    /// Wire size of the legacy transaction a member sends to propose `ixs`
    /// (1 signature; `budget` adds SetComputeUnitLimit + SetComputeUnitPrice,
    /// as a wallet with priority fees would).
    pub fn proposal_size(&self, ixs: &[Instruction], budget: bool) -> usize {
        let mut all = Vec::new();
        if budget {
            all.push(set_compute_unit_limit_ix(200_000));
            let mut price = vec![3u8];
            price.extend_from_slice(&10_000u64.to_le_bytes());
            all.push(Instruction { program_id: COMPUTE_BUDGET, accounts: vec![], data: price });
        }
        all.push(self.vault_transaction_create(ixs));
        let msg = Message::new(&all, Some(&self.member));
        1 + 64 * msg.header.num_required_signatures as usize + msg.serialize().len()
    }

    /// Rewrite every occurrence of `from` (the test admin key) to the vault, so
    /// an instruction built for the VM admin is the one the multisig proposes.
    pub fn as_vault(&self, from: &Address, ix: &Instruction) -> Instruction {
        let mut i = ix.clone();
        for m in i.accounts.iter_mut() {
            if m.pubkey == *from {
                m.pubkey = self.vault;
            }
        }
        i
    }
}

fn disc(name: &str) -> [u8; 8] {
    use sha2::{Digest, Sha256};
    Sha256::digest(format!("global:{name}").as_bytes())[..8].try_into().unwrap()
}

/// Wire size of a legacy transaction of `ixs` paid by `payer` (signatures
/// counted from the message header).
pub fn legacy_size(ixs: &[Instruction], payer: &Address) -> usize {
    let msg = Message::new(ixs, Some(payer));
    1 + 64 * msg.header.num_required_signatures as usize + msg.serialize().len()
}
