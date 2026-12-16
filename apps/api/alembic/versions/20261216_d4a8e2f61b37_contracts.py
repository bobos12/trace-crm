"""contracts: documents sent for signature through TRACE.SIGN (Trace Sign → Contracts)

Additive: two new tables, nothing existing changes. ``contracts`` mirrors one TRACE.SIGN document per row, linked to
a prospect; ``contract_events`` keeps every webhook event once (unique ``event_id``) so retries are harmless.

Revision ID: d4a8e2f61b37
Revises: c3f7a9d14e62
Create Date: 2026-12-16 12:00:00
"""
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = 'd4a8e2f61b37'
down_revision: str | None = 'c3f7a9d14e62'
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        'contracts',
        sa.Column('contact_id', sa.UUID(), nullable=False),
        sa.Column('sign_document_id', sa.String(length=64), nullable=False),
        sa.Column('title', sa.String(length=200), nullable=False),
        sa.Column('status', sa.String(length=20), server_default='draft', nullable=False),
        sa.Column('template_id', sa.String(length=64), nullable=True),
        sa.Column('template_name', sa.String(length=200), nullable=True),
        sa.Column('recipients', postgresql.JSONB(astext_type=sa.Text()), server_default=sa.text("'[]'::jsonb"),
                  nullable=False),
        sa.Column('sent_by_id', sa.UUID(), nullable=True),
        sa.Column('sent_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('completed_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('closed_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('expires_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('decline_reason', sa.String(length=500), nullable=True),
        sa.Column('last_event_at', sa.DateTime(timezone=True), nullable=True),
        sa.Column('id', sa.UUID(), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.CheckConstraint("status in ('draft', 'sent', 'completed', 'declined', 'expired', 'voided')",
                           name=op.f('ck_contracts_status')),
        sa.ForeignKeyConstraint(['contact_id'], ['contacts.id'], name=op.f('fk_contracts_contact_id_contacts'),
                                ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['sent_by_id'], ['users.id'], name=op.f('fk_contracts_sent_by_id_users'),
                                ondelete='SET NULL'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_contracts')),
        sa.UniqueConstraint('sign_document_id', name=op.f('uq_contracts_sign_document_id')),
    )
    op.create_index(op.f('ix_contracts_contact_id'), 'contracts', ['contact_id'], unique=False)
    op.create_index('ix_contracts_status_created', 'contracts', ['status', 'created_at'], unique=False)
    op.create_table(
        'contract_events',
        sa.Column('event_id', sa.String(length=200), nullable=False),
        sa.Column('contract_id', sa.UUID(), nullable=False),
        sa.Column('type', sa.String(length=40), nullable=False),
        sa.Column('occurred_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('received_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('data', postgresql.JSONB(astext_type=sa.Text()), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column('id', sa.UUID(), nullable=False),
        sa.ForeignKeyConstraint(['contract_id'], ['contracts.id'], name=op.f('fk_contract_events_contract_id_contracts'),
                                ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_contract_events')),
        sa.UniqueConstraint('event_id', name=op.f('uq_contract_events_event_id')),
    )
    op.create_index(op.f('ix_contract_events_contract_id'), 'contract_events', ['contract_id'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_contract_events_contract_id'), table_name='contract_events')
    op.drop_table('contract_events')
    op.drop_index('ix_contracts_status_created', table_name='contracts')
    op.drop_index(op.f('ix_contracts_contact_id'), table_name='contracts')
    op.drop_table('contracts')
