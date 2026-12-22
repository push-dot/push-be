INSERT INTO connection_consents (id, user_id, service, version, language, agreed_at) VALUES
    ('fc000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'calendar', '1.0', 'ko', '2026-11-01T00:00:00Z');
INSERT INTO user_consents (user_id, terms_version, age14_at, service_terms_at, privacy_at, updated_at) VALUES
    ('11111111-1111-4111-8111-111111111111', '1.3', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')
ON CONFLICT (user_id) DO UPDATE SET terms_version = EXCLUDED.terms_version, age14_at = EXCLUDED.age14_at,
    service_terms_at = EXCLUDED.service_terms_at, privacy_at = EXCLUDED.privacy_at;
