/**
 * Copyright 2025 Mike Odnis
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * GraphQL operations for Hasura
 */

// Create a new user
export const CREATE_USER = `
  mutation CreateUser(
    $email: String!
    $displayName: String
    $passwordHash: String!
  ) {
    insert_users_one(object: {
      email: $email
      display_name: $displayName
      password_hash: $passwordHash
    }) {
      id
      email
      display_name
      created_at
    }
  }
`;

// Get user by email
export const GET_USER_BY_EMAIL = `
  query GetUserByEmail($email: String!) {
    users(where: {email: {_eq: $email}}) {
      id
      email
      display_name
      photo_url
      created_at
    }
  }
`;

// Get user by email with password (for login); session_version is bound into the token
export const GET_USER_BY_EMAIL_WITH_PASSWORD = `
  query GetUserByEmailWithPassword($email: String!) {
    users(where: {email: {_eq: $email}}) {
      id
      email
      display_name
      photo_url
      password_hash
      session_version
      created_at
    }
  }
`;

// Get user by ID (with session_version, to check the session is not revoked)
export const GET_USER_BY_ID = `
  query GetUserById($userId: uuid!) {
    users(where: {id: {_eq: $userId}}) {
      id
      email
      display_name
      photo_url
      session_version
      created_at
    }
  }
`;

// Get user's short links
export const GET_USER_LINKS = `
  query GetUserLinks($userId: uuid!) {
    short_links(
      where: {user_id: {_eq: $userId}}
      order_by: {created_at: desc}
    ) {
      id
      short_url
      original_url
      custom_alias
      created_at
      is_active
      is_public
      expires_at
      clicks_aggregate {
        aggregate {
          count
        }
      }
    }
  }
`;

// ==================== SHORT LINKS ====================

// Check if a short URL already exists
export const GET_SHORT_LINK_BY_URL = `
  query GetShortLinkByUrl($shortUrl: String!) {
    short_links(where: {short_url: {_eq: $shortUrl}}) {
      id
      short_url
      original_url
      custom_alias
      is_active
      created_at
    }
  }
`;

// Check if a custom alias already exists
export const GET_SHORT_LINK_BY_ALIAS = `
  query GetShortLinkByAlias($customAlias: String!) {
    short_links(where: {custom_alias: {_eq: $customAlias}}) {
      id
      short_url
      original_url
      custom_alias
      is_active
      created_at
    }
  }
`;

// Create a new short link (private unless $isPublic is true)
export const CREATE_SHORT_LINK = `
  mutation CreateShortLink(
    $originalUrl: String!
    $shortUrl: String!
    $customAlias: String
    $userId: uuid
    $expiresAt: timestamptz
    $isPublic: Boolean!
  ) {
    insert_short_links_one(object: {
      original_url: $originalUrl
      short_url: $shortUrl
      custom_alias: $customAlias
      user_id: $userId
      expires_at: $expiresAt
      is_active: true
      is_public: $isPublic
    }) {
      id
      short_url
      original_url
      custom_alias
      is_active
      is_public
      expires_at
      created_at
    }
  }
`;

// Get short link by code (for redirect).
// Intentionally omits `is_active: {_eq: true}` so disabled links return 410 Gone
// (instead of 404 Not Found) and can be cached with their status.
export const GET_SHORT_LINK_BY_CODE = `
  query GetShortLinkByCode($code: String!) {
    short_links(
      where: {
        _or: [
          {short_url: {_eq: $code}}
          {custom_alias: {_eq: $code}}
        ]
      }
      limit: 1
    ) {
      id
      short_url
      original_url
      custom_alias
      is_active
      expires_at
    }
  }
`;

// Get short link by ID (for ownership checks & cache invalidation on update/delete)
export const GET_SHORT_LINK_BY_ID = `
  query GetShortLinkById($id: uuid!) {
    short_links_by_pk(id: $id) {
      id
      user_id
      short_url
      original_url
      custom_alias
      is_active
      expires_at
      created_at
    }
  }
`;

// Update an existing short link
export const UPDATE_SHORT_LINK = `
  mutation UpdateShortLink($id: uuid!, $changes: short_links_set_input!) {
    update_short_links_by_pk(pk_columns: {id: $id}, _set: $changes) {
      id
      user_id
      short_url
      original_url
      custom_alias
      is_active
      is_public
      expires_at
      created_at
    }
  }
`;

// Delete an existing short link
export const DELETE_SHORT_LINK = `
  mutation DeleteShortLink($id: uuid!) {
    delete_short_links_by_pk(id: $id) {
      id
      short_url
      custom_alias
    }
  }
`;

// Record a single click
export const CREATE_CLICK = `
  mutation CreateClick(
    $shortLinkId: uuid!
    $userAgent: String
    $referrer: String
    $ipAddress: String
    $country: String
    $city: String
  ) {
    insert_clicks_one(object: {
      short_link_id: $shortLinkId
      user_agent: $userAgent
      referrer: $referrer
      ip_address: $ipAddress
      country: $country
      city: $city
    }) {
      id
      timestamp
    }
  }
`;

// Batch insert buffered clicks in one GraphQL round-trip
export const CREATE_CLICKS_BATCH = `
  mutation CreateClicksBatch($objects: [clicks_insert_input!]!) {
    insert_clicks(objects: $objects) {
      affected_rows
    }
  }
`;

// Lightweight readiness probe query
export const HEALTH_CHECK_QUERY = `
  query HealthCheck {
    short_links(limit: 1) {
      id
    }
  }
`;

// Get analytics for a short link
export const GET_LINK_ANALYTICS = `
  query GetLinkAnalytics($shortLinkId: uuid!) {
    short_links(where: {id: {_eq: $shortLinkId}}) {
      id
      user_id
      short_url
      original_url
      custom_alias
      created_at
      is_active
      expires_at
      clicks_aggregate {
        aggregate {
          count
        }
      }
      clicks(order_by: {timestamp: desc}, limit: 100) {
        id
        timestamp
        user_agent
        referrer
        ip_address
        country
        city
      }
    }
  }
`;
