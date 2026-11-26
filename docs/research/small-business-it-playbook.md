# Small-business IT playbook: baseline, suite and first week

Research date: 2026-11-20. Research only. Nothing here is built or decided. This is not legal or insurance advice.

Task: a first-week setup checklist and a standard baseline for small businesses (under about 25 people) that one person supports as their IT provider. Every claim cites a primary source. Prices change often. The pages I read show no date for their prices, so each price is "as read on 2026-11-20".

The operator's working rules, from the brief: the client owns every account and pays every bill; everything is written down so the next IT person can take over; the business owner holds break-glass access. The threat model, from the brief: automated attacks exploit new vulnerabilities within hours, and an intruder harvests any secret stored on disk.

## Bottom line

- **Baseline.** Use CIS Controls v8.1 Implementation Group 1 (56 safeguards) as the checklist. CISA's Cyber Essentials and Cross-Sector Performance Goals 2.0 cover the same ground in plainer words, and add two items IG1 does not name: email authentication (SPF, DKIM, DMARC at "reject") and managing risk from your managed service provider. IG1 asks for monthly patching (7.3, 7.4). That is slower than the threat model. Section "Closing the gap to the threat model" says what closes it.
- **Suite.** Choose by the client's laptops and current suite. Both top business plans are listed at $22 per user per month (Microsoft: paid yearly; Google: billing basis unclear on the page).
  - **Default: Microsoft 365 Business Premium.** It is the only plan I checked that includes, in one licence, device management for Windows and Mac (Intune), the policy engine that can require phishing-resistant sign-in (Conditional Access, part of Entra ID P1), and endpoint protection (Defender for Business). Business Standard plus Intune bought on its own also costs $22. The pages I read list neither Entra ID P1 nor Defender for Standard.
  - **Client already on Google: Google Workspace Business Plus**, plus Apple Business for the Macs. Business Plus is the lowest Google plan with Vault (retention and legal search) and Windows device management. In the Google pages I read, I found no macOS management beyond basic inventory. Apple Business became a free service with built-in device management on 2026-04-14, and it can enforce FileVault and software updates.
- **Neither vendor backs up your client's data against your client's own mistakes.** Microsoft lists customer data as always the customer's responsibility. Google says Vault "isn't designed to be a backup or archive tool". Plan a separate backup from day one.
- **The three setup steps that matter most:**
  1. Put the domain, the registrar account and the suite's top admin role in the business's own name, with MFA, registrar lock and auto-renew. Google's super admin recovery depends on control of the domain's DNS.
  2. Create two break-glass accounts that the owner holds, with security keys stored in two places. Do this before you turn on any MFA or sign-in policy.
  3. Require phishing-resistant MFA for every admin and MFA for every user. Then enrol every laptop in device management with disk encryption and forced updates.
- **Your own tools are the biggest shared risk.** CISA documents ransomware that reached a provider's customers through an unpatched remote-management server (AA25-163A). Prefer the vendors' hosted device management over a self-hosted remote-management server on the internet.

## Terms

- **CIS Controls.** A ranked list of security practices from the Center for Internet Security (CIS). Each practice is a **safeguard**.
- **Implementation Group 1 (IG1).** The smallest CIS set: 56 safeguards that CIS calls "essential cyber hygiene".
- **CPG.** CISA's Cross-Sector Cybersecurity Performance Goals, a short list of protections. Version 2.0 has 34 goals.
- **MFA (multifactor authentication).** Sign-in that needs a second proof beyond a password. Google calls it **2SV** (2-Step Verification).
- **Phishing-resistant MFA.** MFA that a fake sign-in page cannot capture or replay. The credential is tied to the real website's address. Examples: security keys and passkeys.
- **Passkey.** A FIDO2 sign-in credential: a key pair, with the private key on a device or in a synced password store. Unlocked with a fingerprint, face or PIN.
- **Security key.** A small hardware device that holds a passkey and never releases it.
- **SSO (single sign-on).** Users sign in once with the suite account and reach other apps through it. **SAML** is the most common protocol for it.
- **Conditional Access.** Microsoft's sign-in policy engine. It needs an Entra ID P1 licence.
- **Entra ID.** Microsoft's directory and sign-in service. **P1** is the paid tier with Conditional Access.
- **Security defaults.** Microsoft's free, on-or-off MFA settings for tenants without P1.
- **Tenant.** One customer's instance of Microsoft 365 or Google Workspace.
- **MDM (mobile device management).** A service that pushes settings, encryption and updates to enrolled devices.
- **ADE (Automated Device Enrollment).** Apple's way to put company-bought devices into an MDM when they are first switched on.
- **RMM (remote monitoring and management).** Software a provider runs to watch, script and remotely control client computers.
- **Break-glass account.** Microsoft calls it an **emergency access account**. An admin account kept only for the case where normal admins are locked out.
- **Registrant.** The person or company that holds the rights to a domain name. ICANN also calls it the "Registered Name Holder".
- **Registrar.** The company you buy and manage the domain through. **Registry.** The operator of the top-level domain, such as Verisign for `.com`.
- **Registrar lock.** A status, `clientTransferProhibited`, that the registrar sets so the registry rejects transfers.
- **Registry lock.** Statuses the registry sets (`serverTransferProhibited`, `serverUpdateProhibited`, `serverDeleteProhibited`). Removing them needs a manual check outside the registrar's website.
- **KEV.** CISA's Known Exploited Vulnerabilities catalog: vulnerabilities that attackers are known to use.
- **E&O (errors and omissions) insurance.** Also called professional liability insurance. It covers claims that your professional work caused a client financial loss.
- **Cyber insurance.** Insurance for costs and claims after a breach or attack.
- **GDAP (granular delegated admin privileges).** Microsoft's way to give a partner limited, time-bound admin access to a customer's tenant.

## First-week checklist for a new client

The order matters. Domain control comes first because account recovery depends on it. Break-glass accounts come before MFA enforcement, so a mistake cannot lock everyone out. Apple verification starts on day 1 because it takes days.

### Before day 1: contract and money

- [ ] Written contract that says which security tasks the provider owns and which the client owns, how and when the provider reports an incident, what backup service is included, and that the provider's own accounts use MFA. CISA asks for each of these in MSP contracts ([AA22-131A](https://www.cisa.gov/news-events/cybersecurity-advisories/aa22-131a)).
- [ ] The contract also says the provider's access ends, and is removed, when the contract ends. CISA notes that disabling provider accounts "can be overlooked when a contract terminates" ([AA22-131A](https://www.cisa.gov/news-events/cybersecurity-advisories/aa22-131a), paraphrased by a fetch tool).
- [ ] Every subscription (suite, domain, password manager, backup, Apple Business) is bought by the client, on the client's payment card, in the client's name.
- [ ] Provider's own E&O and cyber insurance in place, and the client asked about theirs (section 9).

### Day 1: inventory and the domain

- [ ] List every domain, the registrar, the DNS host, the email host, every admin account, every device, every app and every service provider. CIS IG1 1.1, 2.1, 5.1 and 15.1.
- [ ] Look up the registrant of record for each domain. If a former developer or IT person registered it in their own name, they may be the legal holder even if the client paid ([ICANN FAQ](https://www.icann.org/resources/pages/faqs-84-2012-02-25-en)). Fix this first.
- [ ] Registrar account: owned by the business, MFA on, auto-renew on, payment card current. Its contact email sits on a different domain from the one it manages, so a hijacked domain cannot stop the registrar's notices ([SAC044](https://itp.cdn.icann.org/en/files/security-and-stability-advisory-committee-ssac-reports/sac-044-en.pdf)).
- [ ] Registrar lock on (`clientTransferProhibited`, and `clientUpdateProhibited` where offered). Ask the registrar whether it offers registry lock for the domain's top-level domain.
- [ ] If you change the registrant, expect a 60-day transfer lock unless the registrar lets you opt out ([ICANN](https://www.icann.org/resources/pages/name-holder-faqs-2017-10-10-en), [Cloudflare](https://developers.cloudflare.com/registrar/account-options/domain-contact-updates/)). Do not plan a registrar move in the same week.
- [ ] If the client has Macs, start the Apple Business sign-up. The person who signs up must give a legal, human name, so the owner signs up. Apple allows 60 days to verify, and verification can take up to five business days ([Apple](https://support.apple.com/guide/business/sign-up-and-verify-your-organization-axm402206497/web)).

### Day 2: admin accounts and break-glass

- [ ] **Microsoft 365.** Create two cloud-only emergency access accounts on the `*.onmicrosoft.com` domain, with Global Administrator, each with a FIDO2 passkey on a security key. Use a method different from the normal admins' method: for example, normal admins sign in with Windows Hello for Business or a platform credential (both phishing-resistant), and break-glass accounts use hardware keys. On Business Standard, passkey registration is **Not confirmed** (section 2). Exclude them from Conditional Access policies that block sign-in. Store the keys in fireproof safes in separate places ([Microsoft](https://learn.microsoft.com/en-us/entra/identity/role-based-access-control/security-emergency-access)). The owner holds them.
- [ ] **Google Workspace.** At least two super admin accounts, one per person, never shared. Each super admin also has a separate everyday account. Enrol a spare security key and print backup codes ([Google](https://support.google.com/a/answer/9011373?hl=en)). The owner holds one super admin account.
- [ ] Provider access: a named admin account for the provider, with the fewest roles that do the job. A Microsoft partner can use GDAP instead, which the customer must grant ([Microsoft](https://learn.microsoft.com/en-us/partner-center/customers/gdap-introduction)). No shared "admin@" logins.
- [ ] Remove or reset every default and unknown admin account. CIS IG1 4.7, 5.4.

### Day 2–3: sign-in

- [ ] Enrol users in MFA first, then enforce it. Google's enforcement setting has a new-user enrolment period during which "users can sign in with just their passwords" ([Google](https://knowledge.workspace.google.com/admin/security/deploy-2-step-verification)). Keep it short.
- [ ] **Microsoft, Business Premium:** Conditional Access policies that require MFA for all users, block legacy authentication, and require the built-in "Phishing-resistant MFA strength" for admin roles ([authentication strengths](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-authentication-strengths)). Turn security defaults off when these replace them ([security defaults](https://learn.microsoft.com/en-us/entra/fundamentals/security-defaults)).
- [ ] **Microsoft, Business Standard:** leave security defaults on. They require MFA and block legacy authentication, but cannot require a phishing-resistant method.
- [ ] **Google:** enforce 2SV. For admins, set the allowed method to "Only security key", which now accepts security keys and passkeys ([Google](https://knowledge.workspace.google.com/admin/security/deploy-2-step-verification)). Which editions offer this setting is **Not confirmed**. In this mode users cannot generate their own backup codes, so an admin must issue them. Generate and print the super admins' backup codes on day 2, before you turn this on.
- [ ] Deploy the password manager. The owner holds the Owner role. Write down who can recover accounts (section 4).

### Day 3–4: devices

- [ ] Enrol every laptop in MDM: Intune (Business Premium), Google Windows device management (Business Plus), or Apple Business for Macs.
- [ ] Turn on disk encryption with the recovery key escrowed in the MDM: BitLocker on Windows, FileVault on Mac. CIS IG1 3.6.
- [ ] Force updates with a deadline: Intune update rings and Windows Autopatch (Business Premium), Apple Business Software Update configuration for Macs. CIS IG1 7.3, 7.4.
- [ ] Screen lock after at most 15 minutes (2 minutes on phones), firewall on, anti-malware on. CIS IG1 4.3, 4.5, 10.1.
- [ ] Users work without local admin rights. Admin work uses separate accounts. CIS IG1 5.4.

### Day 4: data, mail and logs

- [ ] Backup outside the suite's own trash and retention: Microsoft 365 Backup ($0.15 per GB per month) or a third-party backup for either suite. Keep one copy isolated. Test one restore. CIS IG1 11.2, 11.3, 11.4.
- [ ] Microsoft: raise Exchange deleted-item retention from 14 days to the 30-day maximum. Lengthen OneDrive retention for deleted users above the 30-day default ([Exchange](https://learn.microsoft.com/en-us/exchange/security-and-compliance/recoverable-items-folder/recoverable-items-folder), [OneDrive](https://learn.microsoft.com/en-us/sharepoint/retention-and-deletion)).
- [ ] Email authentication: SPF, DKIM, and DMARC set to "reject" ([CPG 2.0, goal 3.L](https://www.cisa.gov/cybersecurity-performance-goals-2-0-cpg-2-0)).
- [ ] Audit logging on. Know the retention: 180 days in Microsoft Audit (Standard), 6 months for most Google log events. Export longer if the client needs it. Set an alert for any break-glass sign-in. CIS IG1 8.1–8.3.

### Day 5: write it down and test

- [ ] Write the runbook in storage the client owns (their SharePoint or Google Drive, shared with the owner): account inventory, vendor list with contacts, where the break-glass keys are, recovery steps, offboarding steps, incident contacts. No passwords in the runbook. Passwords live only in the password manager. CIS IG1 15.1, 17.1–17.3.
- [ ] The owner signs in once with a break-glass account while you watch. Record the date. Repeat at least every 90 days ([Microsoft](https://learn.microsoft.com/en-us/entra/identity/role-based-access-control/security-emergency-access)).
- [ ] Subscribe to the KEV catalog feed (CSV, JSON or email) ([CISA](https://www.cisa.gov/known-exploited-vulnerabilities-catalog)).
- [ ] Book a short security awareness session for staff: phishing, reporting, lost devices. CIS IG1 14.1–14.8.

### Offboarding a staff member (standing procedure)

1. Disable sign-in at once and sign the user out everywhere. CIS 6.2 says to disable on termination, and notes that disabling instead of deleting "may be necessary to preserve audit trails".
2. Wipe or block company data on their phone ([Microsoft](https://learn.microsoft.com/en-us/microsoft-365/admin/add-users/remove-former-employee)).
3. Give a colleague their mail and files, or transfer the data. In Google, transfer data before deleting; data not transferred is deleted, and you have 20 days to restore a deleted user ([Google, delete](https://knowledge.workspace.google.com/admin/users/delete-or-remove-a-user-from-your-organization), [Google, restore](https://support.google.com/a/answer/1397578?hl=en)). In Microsoft, a deleted user and their data can be restored for 30 days ([Microsoft](https://learn.microsoft.com/en-us/microsoft-365/admin/add-users/restore-user)).
4. Remove them from the password manager and change any shared credential they knew.
5. Delete the account only after the data is safe. Record the date in the runbook.

## Findings

### 1. Baseline: CIS IG1 and CISA

**CIS IG1.** CIS defines IG1 as "essential cyber hygiene" and "an emerging minimum standard of information security for all enterprises", made of 56 safeguards, in both v8 and v8.1 ([CIS IG1](https://www.cisecurity.org/controls/implementation-groups/ig1)). v8.1 adds a "Govern" function to match NIST CSF 2.0 ([CIS v8.1](https://www.cisecurity.org/controls/v8-1)). I read the v8.1 PDF (dated June 2024 inside, August 2024 on the cover) from a copy on an Indiana University site. I did not try CIS's own download page ([mirror](https://researchsoc.iu.edu/resources/crosswalks/cis_controls__v8.1_guide__2024_0801.pdf)). I extracted the IG1 marks from its text. The per-control counts in the PDF add up to 56, and so does the list below.

| Control | IG1 safeguards | What it asks, in short |
| --- | --- | --- |
| 1 Assets | 1.1, 1.2 | Detailed inventory of all devices, reviewed "bi-annually, or more frequently"; deal with unknown devices weekly |
| 2 Software | 2.1, 2.2, 2.3 | Software inventory; only supported software, checked monthly; remove unauthorized software |
| 3 Data | 3.1–3.6 | Data process and inventory; access lists; retention with minimum and maximum times; secure disposal; encrypt end-user devices (BitLocker, FileVault) |
| 4 Secure configuration | 4.1–4.7 | Written secure-configuration process for devices and network; screen lock ≤15 min (≤2 min on phones); firewall on servers and laptops; manage over SSH/HTTPS; change default accounts |
| 5 Accounts | 5.1–5.4 | Account inventory; unique passwords (8+ characters with MFA, 14+ without); disable accounts dormant 45 days; separate admin accounts |
| 6 Access | 6.1–6.5 | Written grant and revoke processes, revoke at once on leaving; MFA for internet-facing apps, remote access and all admin access |
| 7 Vulnerabilities | 7.1–7.4 | Written vulnerability process, reviewed annually; risk-based remediation process, reviewed monthly; automated OS and application patching "monthly, or more frequent" |
| 8 Audit logs | 8.1–8.3 | Log process; collect logs; enough storage |
| 9 Email and browser | 9.1, 9.2 | Supported browsers and mail clients only; DNS filtering |
| 10 Malware | 10.1–10.3 | Anti-malware with automatic updates; autorun off |
| 11 Recovery | 11.1–11.4 | Recovery process; automated backups weekly or more often; protect backups like the original; an isolated copy |
| 12 Network | 12.1 | Network equipment kept up to date, versions reviewed monthly |
| 14 Awareness | 14.1–14.8 | Awareness programme; train staff to recognize social engineering, on authentication, on data handling, on causes of unintentional data exposure, on recognizing and reporting (14.6), on how to identify and report (14.7), and on the dangers of connecting to and transmitting (14.8). The PDF titles of 14.6–14.8 wrap across lines; read them in the PDF |
| 15 Service providers | 15.1 | Inventory of service providers, with a contact for each |
| 17 Incidents | 17.1–17.3 | A named incident handler; contact list for reporting; a reporting process |

Controls 13, 16 and 18 have no IG1 safeguards.

**CISA Cyber Essentials.** A guide for "leaders of small businesses as well as leaders of small and local government agencies", consistent with NIST CSF. It has six elements (Yourself, Your Staff, Your Systems, Your Surroundings, Your Data, Your Crisis Response). Its first steps are automatic backups, MFA where possible, and patching with replacement of unsupported software ([CISA](https://www.cisa.gov/cyber-essentials)).

**CISA CPG 2.0.** 34 goals aligned to NIST CSF 2.0, voluntary, meant in part to "help small- and medium-sized organizations kickstart their cybersecurity efforts" ([CPG](https://www.cisa.gov/cross-sector-cybersecurity-performance-goals), [CPG 2.0 list](https://www.cisa.gov/cybersecurity-performance-goals-2-0-cpg-2-0)). Neither CISA page states a release date or a mapping to CIS.

**How they map (my mapping, not CISA's or CIS's).** Most CPG and Cyber Essentials items match an IG1 safeguard: asset inventory (CIS 1–2), MFA (6.3–6.5), unique credentials and default passwords (4.7, 5.2), revoke on departure (6.2), separate admin accounts (5.4), backups (11), logs (8), malware (10), autorun (10.3), training (14), incident plans (17). Items in CPG 2.0 that IG1 does not name:

- **3.L Enable Email Security:** STARTTLS, SPF, DKIM, and DMARC at "reject".
- **3.F MFA ranking:** phishing-resistant methods (FIDO/WebAuthn, PKI) first, app-based codes second, SMS or voice only when nothing else works. IG1 asks for MFA but does not rank methods.
- **1.E Manage Risks from Managed Service Providers:** contracts should say how and when the MSP notifies the customer. This goal applies to the operator directly.
- **3.O Backups:** test backup and recovery "no less than once per year".

### 2. Identity and productivity suite

Prices are per user per month, in US dollars, as read on 2026-11-20. The pages show no "as of" date. I leave out Google's introductory half price (2026-12-04 to 2027-03-04), because it ends.

| | Google Business Standard | Google Business Plus | Microsoft 365 Business Standard | Microsoft 365 Business Premium |
| --- | --- | --- | --- | --- |
| **Price** | $14.00 | $22.00 | $14.00, paid yearly | $22.00, paid yearly |
| **Price basis** | Page says "All plans billed monthly" and also offers an "Annual" option with a 16% saving, without showing a different figure (fetch-tool read, [Google pricing](https://workspace.google.com/pricing)). Basis **Not confirmed** | Same | Annual subscription with auto-renewal ([Microsoft security pricing](https://www.microsoft.com/en-us/security/pricing/small-medium-business)) | Same |
| **MFA enforcement** | 2SV enforcement by organizational unit or group ([Google](https://knowledge.workspace.google.com/admin/security/deploy-2-step-verification)) | Same | Security defaults: MFA for all, legacy authentication blocked, on or off only ([Microsoft](https://learn.microsoft.com/en-us/entra/fundamentals/security-defaults)) | Conditional Access (Entra ID P1 is included) |
| **Phishing-resistant MFA** | Security keys listed in the edition table. The "Only security key" setting accepts security keys and passkeys. **Not confirmed** which editions get that setting; the help page lists none | Same Security defaults name only the Authenticator app and OATH codes. Whether a Standard tenant can register passkeys is **Not confirmed** (the licence table I read was flattened). Requiring them needs Conditional Access, which needs P1 ([strengths](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-authentication-strengths), [MFA licensing](https://learn.microsoft.com/en-us/entra/identity/authentication/concept-mfa-licensing)) | Built-in "Phishing-resistant MFA strength": FIDO2 security key, Windows Hello for Business or platform credential, certificate-based authentication |
| **SSO to other apps** | Catalog of 200+ preconfigured SAML apps and custom SAML apps ([editions](https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions)) | Same | Entra enterprise applications. Licence limits **Not confirmed** | Same, plus Conditional Access on those apps |
| **Device management** | Fundamental only: basic inventory, endpoint verification, remote sign-out | Advanced: Windows device management, strong passcodes, remote wipe ([endpoint tiers](https://knowledge.workspace.google.com/admin/devices/compare-google-endpoint-management-feature-sets)). macOS management: not found in the pages I read | Not listed for Standard on the pages I read. Intune Plan 1 is $8.00 on its own | Intune Plan 1 included ("Included in Microsoft 365 Business Premium"); Intune manages Windows and macOS |
| **Audit logs** | Audit and investigation tool, alert center. Most log events kept 6 months ([retention](https://support.google.com/a/answer/7061566?hl=en)) | Same | Purview Audit (Standard), 180 days ([Microsoft](https://learn.microsoft.com/en-us/purview/audit-solutions-overview)) | Same, plus Purview audit and eDiscovery features listed as plan highlights |
| **Retention and legal search** | No Vault | Vault for retention, holds and eDiscovery | Exchange deleted-item retention, recycle bins | Purview information protection, data loss prevention, eDiscovery |
| **Endpoint protection** | Not listed | Not listed | Not listed for Standard on the pages I read (the comparison checkmarks did not extract) | Defender for Business and Defender for Office 365 |
| **User cap** | 1–300 | 1–300 | **Not confirmed** (300 is in a search summary only) | **Not confirmed** |

Standalone Microsoft prices on the same page, paid yearly: Entra ID P1 $7.00, Intune P1 $8.00, Defender for Business $3.00. So Business Standard plus Intune P1 is $22.00, the same as Business Premium, without P1 or Defender. Plans without Teams cost less ($10.79 and $18.79). Microsoft's page also says that cancelling a subscription deletes its data.

Windows Autopatch features are available to Business Premium licences since April 2025 ([Microsoft](https://learn.microsoft.com/en-us/windows/deployment/windows-autopatch/overview/windows-autopatch-overview)).

### 3. Shared responsibility: what the vendors back up

**Microsoft.** Microsoft's shared-responsibility page says that for every service type, including SaaS, "you always retain the following responsibilities: Data - You're responsible for your data, including data classification, data protection, encryption decisions, and compliance" ([Microsoft](https://learn.microsoft.com/en-us/azure/security/fundamentals/shared-responsibility)). That page is in the Azure documentation, but its table includes a SaaS column. Microsoft 365 keeps replicated copies for its own resilience, and sells point-in-time backup as a separate pay-as-you-go product, Microsoft 365 Backup ([Microsoft](https://learn.microsoft.com/en-us/microsoft-365/backup/backup-overview)). I found no Microsoft 365 page that says in so many words "we do not back up your data". **Not confirmed.**

| Item | Window | Source |
| --- | --- | --- |
| Deleted mail (Recoverable Items) | 14 days default, "up to a maximum of 30 days" | [Exchange](https://learn.microsoft.com/en-us/exchange/security-and-compliance/recoverable-items-folder/recoverable-items-folder) |
| Deleted OneDrive files (work account) | 93 days, unless the admin changed it | [OneDrive](https://support.microsoft.com/en-us/office/restore-deleted-files-or-folders-in-onedrive-949ada80-0026-4db3-a953-c99083e6a84f) |
| Deleted SharePoint items and sites | 93 days | [Recycle bin](https://support.microsoft.com/en-us/office/restore-items-in-the-recycle-bin-of-a-sharepoint-site-6df466b6-55f2-4898-8d6e-c0dff851a0be), [sites](https://learn.microsoft.com/en-us/sharepoint/restore-deleted-site-collection) |
| Deleted user, with mailbox | 30 days | [Restore a user](https://learn.microsoft.com/en-us/microsoft-365/admin/add-users/restore-user) |
| Deleted user's OneDrive | 30 days default, configurable | [OneDrive retention](https://learn.microsoft.com/en-us/sharepoint/retention-and-deletion) |
| Ended subscription | 90 days in a limited-function account, deleted within 180 days | [Data retention](https://learn.microsoft.com/en-us/compliance/assurance/assurance-data-retention-deletion-and-destruction-overview) |
| Microsoft 365 Backup (paid) | Exchange up to 2 years; OneDrive and SharePoint up to 10 years; 10-minute restore points for 2 weeks; $0.15 per GB per month, restores free | [Backup](https://learn.microsoft.com/en-us/microsoft-365/backup/backup-overview) |

**Google.** The Vault FAQ: "Is Vault a data backup or archive tool? No. Vault isn't designed to be a backup or archive tool." It continues: "You might want a backup to protect your data against human error or ransomware attacks", and names Data Export, user self-export ("if you're a small business with few employees, you can each export and back up your own data"), APIs, and partner tools ([Vault FAQ](https://support.google.com/vault/answer/2539616?hl=en)).

| Item | Window | Source |
| --- | --- | --- |
| Gmail Trash | 30 days, user restores | [Restore email](https://knowledge.workspace.google.com/admin/support/troubleshooting/restore-a-users-permanently-deleted-email) |
| Gmail after Trash | Admin "Restore data" for messages deleted within the last 25 days | Same |
| Drive Trash | 30 days | [Drive](https://support.google.com/drive/answer/2405957?hl=en) |
| Drive after Trash | Admin restore within 25 days after the user empties Trash, then purged | [Recover Drive](https://support.google.com/a/answer/6052340?hl=en) |
| Deleted user | 20 days. "After 20 days, the data is gone and you can't restore it." | [Restore user](https://support.google.com/a/answer/1397578?hl=en) |

### 4. Password managers, business tiers

Prices as read on 2026-11-20, US dollars.

| | 1Password Teams Starter Pack | 1Password Business | Bitwarden Teams | Bitwarden Enterprise |
| --- | --- | --- | --- | --- |
| **Price** | $24.95 per month, billed yearly, includes 10 users ([1Password](https://1password.com/business-pricing)) | $8.99 per user per month, billed yearly | $4 per user per month, billed annually ([Bitwarden](https://bitwarden.com/pricing/business/)) | $6 per user per month, billed annually |
| **SSO** | **Not confirmed**. The SSO help page names only Business ([1Password](https://support.1password.com/sso-get-started/)) | Unlock with SSO | No | Yes |
| **Admin recovery** | Owners and administrators can recover team members ([1Password](https://support.1password.com/recovery/)) | Same, plus custom groups with only the "Recover Accounts" permission ([plan](https://support.1password.com/team-recovery-plan/)) | No (pricing table) | Yes, "account recovery administration", Enterprise only ([Bitwarden](https://bitwarden.com/help/account-recovery/)) |
| **Emergency access** | No delayed-access feature found. Owner redundancy and the Emergency Kit instead | Same | Yes, for the member's individual vault ([Bitwarden](https://bitwarden.com/help/emergency-access/)) | Same |
| **Free family plan for users** | Not confirmed | Listed in the comparison | No | Yes |

Facts that shape the design:

- 1Password: "You can't recover your own account, so make sure you add at least one other person to the Owners group" ([plan](https://support.1password.com/team-recovery-plan/)). Recovery codes are not available for team accounts (search result only, **Not confirmed** by a direct read).
- 1Password: "It's crucial to the security of your 1Password instance that the permission to recover accounts isn't given to people and groups that have administrative access to the email systems of your organization" ([best practices](https://support.1password.com/business-security-practices/)). A one-person provider is the email admin. See "Open risks".
- Bitwarden emergency access covers the grantor's individual vault ("view/read access to all items in your individual vault", fetch-tool quote). It does not cover shared organization items. The owner's break-glass path to shared items is an Owner role in the organization. Emergency access is unavailable when the organization uses the Automatic confirmation policy.
- Bitwarden account recovery does not let anyone see the old master password, and it does not bypass SSO.

### 5. Device management for mixed Windows and Mac

| Option | Cost | Windows | Mac | Disk encryption | Update enforcement |
| --- | --- | --- | --- | --- | --- |
| **Intune P1** (in Business Premium, or $8.00 alone) | Included in Premium | Yes | Yes, with ADE through Apple Business ([Microsoft](https://learn.microsoft.com/en-us/intune/intune-service/enrollment/device-enrollment-program-enroll-macos)) | BitLocker; FileVault with recovery-key escrow, including automatic encryption at setup on macOS 14+ ([BitLocker](https://learn.microsoft.com/en-us/intune/intune-service/protect/encrypt-devices), [FileVault](https://learn.microsoft.com/en-us/intune/intune-service/protect/encrypt-devices-filevault)) | Windows update rings and quality update policy ([Microsoft](https://learn.microsoft.com/en-us/intune/intune-service/protect/windows-update-for-business-configure)); Apple updates with deadlines on macOS 14+ ([Microsoft](https://learn.microsoft.com/en-us/intune/intune-service/protect/software-updates-macos)); expedited Windows updates need a Windows licence with Autopatch ([Microsoft](https://learn.microsoft.com/en-us/intune/intune-service/protect/windows-10-expedite-updates)) |
| **Google endpoint management** | Advanced tier in Business Plus | Windows device management (advanced tier) | Not found in the pages I read | Google has a help page titled "Configure BitLocker on Windows 10 or 11 devices"; I did not read it. **Not confirmed** | Google has a help page titled "Manage automatic updates for Windows 10 or 11 devices"; I did not read it. **Not confirmed** |
| **Apple Business** (built-in MDM) | Free since 2026-04-14 in the US and 200+ countries ([Apple newsroom](https://www.apple.com/newsroom/2026/03/introducing-apple-business-a-new-all-in-one-platform-for-businesses-of-all-sizes/)) | No | Yes: Configurations and Blueprints ([Apple](https://support.apple.com/guide/business/manage-the-built-in-device-management-service-axmc7864dd73/web)) | FileVault configuration; recovery keys stored encrypted with a certificate you upload ([Apple](https://support.apple.com/en-gb/guide/business/axm1dd824baf/web)) | Default: users get 7 days' notice for updates and 14 for upgrades, then install at 5:00 pm on the last day; custom dates possible ([Apple](https://support.apple.com/en-au/guide/business/axm5c4b3c81d/web)) |
| **Fleet** | Free $0; Premium $7.00 per host per month ([Fleet](https://fleetdm.com/pricing)) | Yes | Yes | Escrowed keys listed (tier **Not confirmed**, flattened table) | "Enforce operating system (OS) updates" (tier **Not confirmed**) |

Apple Business replaced Apple Business Manager ("Apple Business Manager is now Apple Business", [Apple](https://support.apple.com/guide/apple-business-manager/intro-to-apple-business-manager-axm5a2a3e5b3/web)). It can create Managed Apple Accounts from Google Workspace or Microsoft Entra ID. Fleet's managed cloud is only for customers with 700+ hosts, so a small client self-hosts Fleet. Fleet's licence is MIT except the `ee/` directory, which has its own licence ([LICENSE](https://raw.githubusercontent.com/fleetdm/fleet/main/LICENSE)).

**Lowest-cost managed option.** For a client on Microsoft, Business Premium already includes Intune for both platforms, so the extra cost is zero. For a client on Google Business Plus, Windows is managed by Google and Macs by Apple Business, also at no extra cost, in two consoles. Fleet adds a server the provider must patch and expose, which conflicts with the threat model.

### 6. Domain and DNS

- **Status codes.** ICANN: "Client status codes are set by registrars." "Server status codes are set by registries, and they take precedence over client codes." `clientTransferProhibited` "tells your domain's registry to reject requests to transfer the domain". Some registry operators offer a Registry Lock Service that sets the server statuses, requested through the registrar, and removing it can take longer ([ICANN EPP codes](https://www.icann.org/resources/pages/epp-status-codes-2014-06-16-en)).
- **Registry lock for .com.** Verisign offers it for `.com`, `.net`, `.cc` and `.name` "through participating domain name registrars". To unlock, "an authorized individual at the registrar must submit a request to Verisign", who calls that person, and the person must give "an individual security phrase" ([Verisign](https://www.verisign.com/resources/registrar-resources/registry-lock/)). No price on the page.
- **A major registrar.** Cloudflare Registrar keeps domains locked "until you choose to unlock them", offers one-click DNSSEC, and offers registry lock and out-of-band verification only to Enterprise customers, as "Custom Domain Protection" ([Cloudflare](https://www.cloudflare.com/domains/)). Cloudflare also documents the 60-day lock after a registrant change and the opt-out box ([Cloudflare](https://developers.cloudflare.com/registrar/account-options/domain-contact-updates/)). I did not read GoDaddy's or other registrars' pages directly. **Not confirmed** for them.
- **Why the domain must be in the business's name.** ICANN: "The registrant, also known as the 'Registered Name Holder' is the person or entity that holds the rights to a domain name." A developer hired to manage it "may have registered the domain name using their own contact details (even if you have paid them to register and manage the domain name)" ([ICANN FAQ](https://www.icann.org/resources/pages/faqs-84-2012-02-25-en)). Registrants must keep their contact data accurate and current ([ICANN](https://www.icann.org/resources/pages/benefits-2013-09-16-en)).
- **The domain controls account recovery.** Google's recovery wizard for a locked-out super admin checks control of the domain, "so the admin needs to have the credentials to edit the domain DNS settings with their registrar" ([Google](https://support.google.com/a/answer/9011373?hl=en)). Apple Business offers DNS TXT validation as one way to verify an organization (search result; **Not confirmed** by a direct read). My inference from Google's page: whoever holds the registrar account can take over the Google tenant through recovery.
- **Account security guidance.** ICANN's Security and Stability Advisory Committee published SAC044, "A Registrant's Guide to Protecting Domain Name Registration Accounts" ([PDF](https://itp.cdn.icann.org/en/files/security-and-stability-advisory-committee-ssac-reports/sac-044-en.pdf)). It says to:
  - keep a multi-factor token "safe from loss, damage, or unauthorized use" if the registrar supports one, and "use different credentials for each account";
  - "securely escrow all registration account credentials" and "define and implement a recovery process with detailed auditing";
  - assign contact email addresses "to mail servers named outside that domain and registration account", so an attacker who takes the domain cannot block the registrar's notices;
  - make sure `clientTransferProhibited` and `clientUpdateProhibited` are set;
  - "consider setting registry locks as a complement to registrar locks".

### 7. Emergency access and recovery

**Microsoft** ([emergency access](https://learn.microsoft.com/en-us/entra/identity/role-based-access-control/security-emergency-access)):

- "Create two or more emergency access accounts." They "should be cloud-only accounts that use the *.onmicrosoft.com domain" and are not federated or synced.
- Global Administrator role. Passkey (FIDO2) is the recommended method. Use a method different from the normal admins' method.
- Exclude them from Conditional Access policies that block or restrict sign-in.
- "Store credentials in secure, fireproof safes that are in secure, separate locations."
- Alert on every sign-in. Microsoft's example uses Azure Monitor, which needs sign-in logs sent to Azure (a possible extra cost, **Not confirmed** for a small tenant).
- "Validate account functionality at least every 90 days", and after IT staff changes.
- Microsoft's security-defaults page repeats the recommendation: "two cloud-only emergency access accounts permanently assigned the Global Administrator role" ([Microsoft](https://learn.microsoft.com/en-us/entra/fundamentals/security-defaults)).

**Google** ([admin best practices](https://support.google.com/a/answer/9011373?hl=en)):

- Set up multiple super admin accounts, each managed by a separate person. "Avoid sharing an admin account."
- "Give each super administrator 2 accounts": one super admin, one for daily work.
- Use security keys for 2SV. Enrol a spare key and store it safely. Generate and print backup codes.
- Add recovery phone and email. If self-recovery is off and no other super admin can help, the recovery wizard asks about the organization and checks DNS control.

**For the operator's model.** The owner holds one break-glass account (Microsoft) or one super admin account (Google), with two security keys in two places. The provider holds a separate named admin account. The runbook says where the keys are and how to test them.

### 8. Tooling for a one-person provider

| Tool | Kind | Licence | Price model |
| --- | --- | --- | --- |
| NinjaOne | RMM, hosted | Proprietary | Per device, by quote. Page says from $3.75 per device per month for 50 or fewer endpoints ([NinjaOne](https://www.ninjaone.com/pricing/)) |
| MeshCentral | Remote access and management, self-hosted | Apache-2.0 (GitHub) | Free |
| Tactical RMM | RMM, self-hosted | Tactical RMM License; it states it "is not an open-source software license" ([LICENSE](https://raw.githubusercontent.com/amidaware/tacticalrmm/develop/LICENSE.md)). It permits "the hosting and use of the Licensed Software to monitor and manage in-house networks/systems and/or customer networks/systems". It needs AmidaWare's written approval to offer the software itself as part of a commercial service, such as SaaS, managed hosting, or installation and configuration services | Free to self-host. Whether a provider's paid setup work counts as "installation and/or configuration services" is a question for AmidaWare |
| Fleet | MDM and device queries | MIT core, `ee/` under its own licence | $0 or $7.00 per host per month |
| Action1 | Patch management | Proprietary | **Not confirmed** (pricing page refused the fetch) |
| BookStack | Documentation wiki, self-hosted | MIT (GitHub) | Free |

For documentation, the operator's rule (the next IT person can take over) favours the client's own SharePoint or Google Drive over a provider-owned tool. The client then keeps the runbook when the provider leaves.

**RMM is the provider's biggest risk.** CISA reports ransomware actors who exploited an unpatched SimpleHelp RMM (CVE-2024-57727) to reach a software provider's downstream customers ([AA25-163A](https://www.cisa.gov/news-events/cybersecurity-advisories/aa25-163a)). CISA also warns that attackers "can exploit trust relationships in MSP networks" ([AA23-025A](https://www.cisa.gov/news-events/cybersecurity-advisories/aa23-025a), fetch-tool quote). One provider's tool reaches every client.

### 9. Insurance and contracts

This varies by country and by US state. Read the policy wording and ask a licensed broker. This section is not advice.

- **E&O (technology professional liability).** The Hartford: it protects technology professionals "from any errors, omissions, mistakes, or negligence in the technology services or products they provide", and helps cover lawsuits, legal fees, court costs, settlements and judgments ([The Hartford](https://www.thehartford.com/professional-liability-insurance/technology)). Travelers: "E&O coverage is designed to cover defense costs whether or not there is a proven error in the work delivered" ([Travelers](https://www.travelers.com/small-business-insurance/technology-services)).
- **Cyber is separate.** Travelers: cyber liability and data breach coverage covers claims from "unauthorized access to or use of client information, an event that neither general liability nor errors and omissions (E&O) covers" (same page). NAIC, the US association of state insurance regulators: "Most commercial property and general liability policies do not cover cyber risks", and cyber policies "are highly customized" ([NAIC](https://content.naic.org/insurance-topics/cybersecurity), updated 2024-05-09).
- **What a cyber policy should cover.** The US Federal Trade Commission lists first-party costs (legal counsel on notification duties, data recovery, customer notification, business interruption, crisis management, cyber extortion and fraud, forensics, fines) and third-party costs (payments to affected consumers, claims and settlements, litigation and regulatory response). It suggests asking for "duty to defend" wording and a breach hotline that is always open ([FTC](https://www.ftc.gov/business-guidance/small-businesses/cybersecurity/cyber-insurance), fetch-tool quotes).
- **Claims-made.** Many E&O policies cover only claims first made during the policy period. I saw this only in a search summary of insurer pages. **Not confirmed** by a direct read. Ask the broker about the retroactive date.
- **Contracts.** CISA asks that MSP contracts "transparently identify ownership of ICT security roles and responsibilities", say how and when the MSP reports incidents, include backups that meet the customer's recovery needs, and require MFA on all MSP accounts ([AA22-131A](https://www.cisa.gov/news-events/cybersecurity-advisories/aa22-131a), fetch-tool quotes).

## Closing the gap to the threat model

IG1 asks for patches "monthly, or more frequent". The brief's threat model says exploits arrive within hours. These steps close the gap without new servers:

- **Updates install themselves, with short deadlines.** Windows Autopatch (Business Premium) and update rings; Apple Business or Intune deadlines for Macs. Apple's default is 7 days for updates; set a shorter custom date when KEV lists a flaw in macOS.
- **KEV drives urgent work.** CISA says to use KEV "as an input to their vulnerability management prioritization framework" ([CISA](https://www.cisa.gov/known-exploited-vulnerabilities-catalog)). CISA asks MSPs to "prioritize applying security updates to software containing known exploited vulnerabilities" (AA22-131A, paraphrased).
- **Nothing at the client listens on the internet.** A cloud suite plus cloud MDM leaves no client server to patch. CISA's AA25-163A advises not to expose remote services such as RDP to the internet.
- **No secrets on disk.** Disk encryption protects a lost or stolen laptop. It does not protect a laptop that is running and compromised. So: credentials live only in the password manager; the runbook holds no secrets; BitLocker and FileVault recovery keys live in the MDM, not in files; break-glass keys are hardware that cannot be copied.
- **Phishing-resistant MFA for admins.** A stolen password or relayed code then does not give an attacker an admin session.

## Open risks

- **CIS licence for commercial use.** The CIS Controls are under CC BY-NC-ND 4.0. The PDF says you may use them as a framework inside and outside your organization "for non-commercial purposes only", and that "Commercial use of the CIS Controls is subject to the prior approval of the Center for Internet Security". A paid IT service may count as commercial use. Ask CIS before you put CIS text in client deliverables. The CISA documents have no such limit that I saw.
- **1Password recovery versus a one-person provider.** 1Password says recovery permission must not sit with people who administer email. The provider is the email admin. Options: the owner holds Owner and recovery, and the provider does not; or a second trusted person at the client holds recovery. This is a decision for the operator and each client.
- **Bitwarden Teams has no admin recovery.** My inference: a user who forgets their master password on Teams loses their individual vault, unless they set up emergency access themselves. Shared organization items stay reachable through other members. Enterprise ($6) adds recovery.
- **Phishing-resistant MFA on Microsoft Business Standard.** It cannot be required without Entra ID P1 (at least $7.00 more per user). A client on Standard keeps phishable MFA, or upgrades.
- **Google macOS management.** Not found in Google's pages. A Google client with Macs needs Apple Business as a second console.
- **Apple Business is new (2026-04-14).** Feature availability varies by country. The newsroom article does not say whether third-party MDMs still work alongside it.
- **The provider's own accounts and tools.** One compromise of the provider's laptop, password manager or RMM reaches every client. Keep one named admin account per client, no shared credentials across clients (CISA AA22-131A), and no self-hosted RMM on the public internet.
- **Unconfirmed items that could change the checklist:** which Google editions get "Only security key"; Microsoft user caps; Entra SSO licence limits; Google BitLocker and Windows update settings; Fleet tier placement; Action1 pricing; GoDaddy and other registrars' lock and 2FA options; claims-made terms.
- **Prices.** All prices here were read on 2026-11-20 from pages with no date. Check them again before quoting a client.

## Sources

All pages were read on 2026-11-20, through a fetch tool or a direct download, unless the entry says otherwise. Two kinds of quote appear in the text. Quotes from Microsoft Learn, Google's Vault FAQ and restore pages, ICANN's FAQs, Verisign, Apple's support guide, 1Password, the CIS PDF, The Hartford, Travelers and the licence files were seen in the raw page text. Quotes from cisa.gov, the CIS IG1 web page, Google's 2SV page, ICANN's EPP status page, Bitwarden, NAIC and the FTC came back through a summarising fetch tool; "fetch-tool quote" marks some of them, and all of them may differ in small words from the page.

- CIS: https://www.cisecurity.org/controls/implementation-groups/ig1, https://www.cisecurity.org/controls/v8-1, CIS Controls v8.1 PDF via https://researchsoc.iu.edu/resources/crosswalks/cis_controls__v8.1_guide__2024_0801.pdf (mirror; CIS download is https://learn.cisecurity.org/cis-controls-download)
- CISA: https://www.cisa.gov/cyber-essentials, https://www.cisa.gov/cross-sector-cybersecurity-performance-goals, https://www.cisa.gov/cybersecurity-performance-goals-2-0-cpg-2-0, https://www.cisa.gov/known-exploited-vulnerabilities-catalog, https://www.cisa.gov/news-events/cybersecurity-advisories/aa22-131a, https://www.cisa.gov/news-events/cybersecurity-advisories/aa23-025a, https://www.cisa.gov/news-events/cybersecurity-advisories/aa25-163a
- Google: https://workspace.google.com/pricing, https://knowledge.workspace.google.com/admin/getting-started/editions/compare-business-editions, https://knowledge.workspace.google.com/admin/devices/compare-google-endpoint-management-feature-sets, https://knowledge.workspace.google.com/admin/security/deploy-2-step-verification, https://knowledge.workspace.google.com/admin/apps/set-up-your-own-custom-saml-app, https://support.google.com/a/answer/9011373, https://support.google.com/a/answer/1397578, https://support.google.com/a/answer/6052340, https://support.google.com/a/answer/7061566, https://support.google.com/drive/answer/2405957, https://support.google.com/vault/answer/2539616, https://knowledge.workspace.google.com/admin/support/troubleshooting/restore-a-users-permanently-deleted-email, https://knowledge.workspace.google.com/admin/users/delete-or-remove-a-user-from-your-organization
- Microsoft: https://www.microsoft.com/en-us/security/pricing/small-medium-business (other microsoft.com pricing pages blocked the fetch), https://learn.microsoft.com/en-us/entra/fundamentals/security-defaults, https://learn.microsoft.com/en-us/entra/identity/authentication/concept-authentication-strengths, https://learn.microsoft.com/en-us/entra/identity/authentication/concept-authentication-passkeys-fido2, https://learn.microsoft.com/en-us/entra/identity/authentication/concept-mfa-licensing, https://learn.microsoft.com/en-us/entra/identity/role-based-access-control/security-emergency-access, https://learn.microsoft.com/en-us/azure/security/fundamentals/shared-responsibility, https://learn.microsoft.com/en-us/microsoft-365/backup/backup-overview, https://learn.microsoft.com/en-us/microsoft-365/admin/add-users/restore-user, https://learn.microsoft.com/en-us/microsoft-365/admin/add-users/remove-former-employee, https://learn.microsoft.com/en-us/exchange/security-and-compliance/recoverable-items-folder/recoverable-items-folder, https://learn.microsoft.com/en-us/sharepoint/retention-and-deletion, https://learn.microsoft.com/en-us/sharepoint/restore-deleted-site-collection, https://support.microsoft.com/en-us/office/restore-deleted-files-or-folders-in-onedrive-949ada80-0026-4db3-a953-c99083e6a84f, https://support.microsoft.com/en-us/office/restore-items-in-the-recycle-bin-of-a-sharepoint-site-6df466b6-55f2-4898-8d6e-c0dff851a0be, https://learn.microsoft.com/en-us/compliance/assurance/assurance-data-retention-deletion-and-destruction-overview, https://learn.microsoft.com/en-us/purview/audit-solutions-overview, https://learn.microsoft.com/en-us/intune/intune-service/protect/encrypt-devices, https://learn.microsoft.com/en-us/intune/intune-service/protect/encrypt-devices-filevault, https://learn.microsoft.com/en-us/intune/intune-service/protect/software-updates-macos, https://learn.microsoft.com/en-us/intune/intune-service/protect/windows-update-for-business-configure, https://learn.microsoft.com/en-us/intune/intune-service/protect/windows-10-expedite-updates, https://learn.microsoft.com/en-us/intune/intune-service/enrollment/device-enrollment-program-enroll-macos, https://learn.microsoft.com/en-us/windows/deployment/windows-autopatch/overview/windows-autopatch-overview, https://learn.microsoft.com/en-us/partner-center/customers/gdap-introduction
- Apple: https://www.apple.com/newsroom/2026/03/introducing-apple-business-a-new-all-in-one-platform-for-businesses-of-all-sizes/, https://support.apple.com/guide/apple-business-manager/intro-to-apple-business-manager-axm5a2a3e5b3/web, https://support.apple.com/guide/business/manage-the-built-in-device-management-service-axmc7864dd73/web, https://support.apple.com/en-gb/guide/business/axm1dd824baf/web, https://support.apple.com/en-au/guide/business/axm5c4b3c81d/web, https://support.apple.com/guide/business/sign-up-and-verify-your-organization-axm402206497/web, https://www.apple.com/business/enterprise/it/
- Password managers: https://1password.com/business-pricing, https://1password.com/product/teams-small-business-password-manager, https://support.1password.com/recovery/, https://support.1password.com/team-recovery-plan/, https://support.1password.com/business-security-practices/, https://support.1password.com/sso-get-started/, https://bitwarden.com/pricing/business/, https://bitwarden.com/help/emergency-access/, https://bitwarden.com/help/account-recovery/
- Device and provider tools: https://fleetdm.com/pricing, https://raw.githubusercontent.com/fleetdm/fleet/main/LICENSE, https://raw.githubusercontent.com/amidaware/tacticalrmm/develop/LICENSE.md, https://www.ninjaone.com/pricing/, GitHub API licence fields for Ylianst/MeshCentral and BookStackApp/BookStack
- Domains: https://www.icann.org/resources/pages/epp-status-codes-2014-06-16-en, https://www.icann.org/resources/pages/benefits-2013-09-16-en, https://www.icann.org/resources/pages/faqs-84-2012-02-25-en, https://www.icann.org/resources/pages/name-holder-faqs-2017-10-10-en, https://itp.cdn.icann.org/en/files/security-and-stability-advisory-committee-ssac-reports/sac-044-en.pdf (downloaded and read as text), https://www.verisign.com/resources/registrar-resources/registry-lock/, https://www.cloudflare.com/domains/, https://developers.cloudflare.com/registrar/account-options/domain-contact-updates/
- Insurance: https://www.thehartford.com/professional-liability-insurance/technology, https://www.travelers.com/small-business-insurance/technology-services, https://content.naic.org/insurance-topics/cybersecurity, https://www.ftc.gov/business-guidance/small-businesses/cybersecurity/cyber-insurance
- Pages that refused the fetch: microsoft.com plan pages (blocked as automated), https://www.action1.com/pricing/ (403), https://www.hiscox.com/ (403).
