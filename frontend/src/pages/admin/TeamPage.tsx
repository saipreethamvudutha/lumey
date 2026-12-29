import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Users } from 'lucide-react';
import { cn } from '@/lib/cn';
import api from '@/api/client';

async function getResourceAllocation() {
  const { data } = await api.get('/analytics/resource-allocation');
  return data.data;
}

export function TeamPage() {
  const { data, isLoading } = useQuery({ queryKey: ['resource-allocation'], queryFn: getResourceAllocation });
  const [projectFilter, setProjectFilter] = useState('');

  const users = data?.users || [];
  const projects = data?.projects || [];

  const filteredUsers = projectFilter
    ? users.filter((u: any) => u.projects.some((p: any) => p.projectId === projectFilter))
    : users;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <Users size={24} className="text-brand-600" />
          <h1 className="text-2xl font-bold text-content">People at work</h1>
        </div>
        <select
          value={projectFilter}
          onChange={(e) => setProjectFilter(e.target.value)}
          className="bg-surface text-content border border-line-strong rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500"
        >
          <option value="">All Projects</option>
          {projects.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </div>

      {isLoading ? (
        <div className="space-y-3 animate-pulse">
          {[1, 2, 3, 4].map((i) => <div key={i} className="h-24 bg-surface-muted rounded-xl" />)}
        </div>
      ) : !filteredUsers.length ? (
        <div className="bg-surface rounded-xl border border-line py-16 text-center">
          <Users size={32} className="mx-auto text-content-muted mb-3" />
          <p className="text-content-muted">No team members found</p>
        </div>
      ) : (
        <div className="space-y-4">
          {filteredUsers.map((user: any) => {
            const isIdle = user.totalTasks === 0;
            return (
              <div key={user.userId} className={cn('bg-surface rounded-xl border overflow-hidden',
                'border-line')}>
                {/* Person header */}
                <div className="flex items-center gap-4 px-5 py-4">
                  <div className="w-10 h-10 rounded-full bg-accent-soft flex items-center justify-center text-sm font-semibold text-accent shrink-0">
                    {user.userName.charAt(0)}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="font-medium text-content">{user.userName}</p>
                      <span className="text-xs bg-surface-muted text-content-secondary rounded-full px-2 py-0.5 capitalize">
                        {user.role.toLowerCase().replace('_', ' ')}
                      </span>
                      {isIdle && (
                        <span className="text-xs bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300 rounded-full px-2 py-0.5">Available</span>
                      )}
                    </div>
                    <div className="flex items-center gap-4 mt-1 text-xs text-content-muted">
                      <span>{user.totalTasks} active tasks</span>
                    </div>
                  </div>
                </div>

                {/* Project allocation breakdown */}
                {user.projects.length > 0 && (
                  <div className="border-t border-line px-5 py-3 bg-surface-muted">
                    <div className="flex gap-3 flex-wrap">
                      {user.projects.filter((p: any) => p.tasks > 0).map((p: any) => (
                        <div key={p.projectId} className="flex items-center gap-2 bg-surface border border-line rounded-lg px-3 py-1.5">
                          <span className="text-xs font-medium text-content-secondary">{p.projectName}</span>
                          <span className="text-[10px] text-content-muted">{p.tasks} tasks</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
