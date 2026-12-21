<!-- tools: apply_to_posting -->
# 공고 찾기·마감 확인 절차

1. 조건이 있으면 search_postings로 찾아요. 결과가 없으면 단어로 나눠 다시 찾아요.
2. 맞는 공고를 넓게 볼 때는 find_matching_postings를 써요.
3. 저장한 공고는 list_bookmarks로 봐요. 마감일과 days_left를 함께 확인해요.
4. 공고 내용은 get_posting으로 읽어요. 외부 페이지는 사용자가 준 링크나 공고가 가리키는 주소만 read_page로 열어요.
5. 지원하기 전에 list_applications로 지금 상태를 확인해요. 지원은 apply_to_posting으로 하고 항상 사용자 승인을 받아요.
6. 일정은 list_calendar_events로 봐요. 마감이 가까우면 days_left를 기준으로 먼저 챙길 일을 정해요.