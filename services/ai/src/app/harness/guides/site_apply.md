<!-- tools: site_open, site_click, site_type, site_select, site_upload, site_fill_secret, site_submit, site_close -->
# 사이트 지원 절차

1. site_open으로 공고 페이지를 열어요. 로그인 없이 먼저 읽어요.
2. 지원서 칸은 site_type, site_select, site_upload로 채워 둬요. 로그인 칸은 site_fill_secret으로만 채워요.
3. 비밀을 쓰기 전에는 request_secret_use로 사용자 확인을 받아요.
4. 제출, 삭제, 저장처럼 되돌릴 수 없는 버튼은 site_submit으로 사용자 확인을 받은 뒤에만 눌러요.
5. 결과가 blocked면 보안문자나 추가 인증 단계예요. 더 진행하지 말고 사용자가 사이트에서 직접 끝내야 한다고 알려요.
6. left_site면 그 페이지는 쓰지 않아요. not_allowed면 사용자가 직접 해야 하는 일이에요.
7. needs_approval이면 승인 카드는 아직 없어요. 글로 묻지 말고 바로 site_submit을 불러 카드를 열어요.
8. site_submit 결과에 submitted: true가 있을 때만 제출한 거예요. 없으면 note를 그대로 전해요.
9. changed가 오면 filled에 맞춰 승인 카드를 다시 열어요. 결제나 회원 탈퇴는 확인을 받아도 하지 않아요.
10. 일이 끝나면 site_close로 닫아요.